/**
 * What OpenCode prints on a headless pass run with `--format json`: one JSON
 * event per line, each carrying the session it belongs to (`sessionID`,
 * `ses_…`). Three kinds are read here:
 *
 * - **`step_finish`**: one model request ended. Its `part` carries the
 *   request's `cost` in US dollars and its `tokens`: `input` (uncached),
 *   `output`, `reasoning`, and `cache.read` and `cache.write`. A pass's
 *   usage is the sum over its steps. Its input is the uncached, cache-read
 *   and cache-written input together and its output the output and
 *   reasoning together, so a price that does not separate cached input or
 *   reasoning prices it conservatively, as Claude Code's reading does. A
 *   step with positive tokens and `cost === 0` is treated as unpriced
 *   (`costUsd: null`), so unpriced models never silently record `$0.00`
 *   spend. The cost is the pass's only where every step carries one; where
 *   only some do, their sum is kept apart from the other steps' tokens, so a
 *   price covers those tokens alone. Where any step has incomplete token or
 *   cost data or any JSON event is unreadable, the pass's total stays unknown
 *   while any positive cost reported by readable steps is kept in
 *   `partlyReported` with `null` unpriced tokens so settlement counts it
 *   beside the reservation without estimating from tokens.
 * - **`error`**: the pass stopped on an error, a provider's refusal among
 *   them; `shared/outbound/provider-refusal.ts` reads that event's class.
 * - The `sessionID` any event carries names the session.
 *
 * Only the last error's name and message are held for launch diagnostics.
 * The owner must redact them before keeping a diagnostic. The collector holds at most
 * `LINE_CHARS` of an unfinished line: a longer line is skipped to its end,
 * and when its opening names it a finished step or an error, or names no
 * type, the pass's total stays unknown while any positive cost already
 * reported by readable steps is preserved. A refusal
 * an error event that long carries is not read.
 */
import { swallow } from "../errors.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import {
  classifyProviderRefusal,
  type ProviderRefusal,
} from "../outbound/provider-refusal.ts";
import { currentMs } from "../time.ts";
import type {
  HarnessUsage,
  NotSupplied,
  PermissionRequestScanner,
  StopClass,
} from "./port.ts";

type Event = Record<string, unknown>;

/** An OpenCode session id. */
const SESSION = /^ses_[A-Za-z0-9]{8,64}$/;

interface OpenCodeTokens {
  input: number;
  cache: { read: number; write: number };
  output: number;
  reasoning: number;
}

export interface OpenCodeDiagnosticEvents {
  sessionID: string | null;
  steps: number;
  tokens: OpenCodeTokens | null;
  costUsd: number | null;
  error: { name: string | null; message: string | null } | null;
}

/** Whether `value` has the shape of an OpenCode session id. */
export function isOpenCodeSession(value: string): boolean {
  return SESSION.test(value);
}

function mapping(value: unknown): Event | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Event)
    : null;
}

/** The events in `text`, one per line; non-JSON log lines are skipped. */
function events(text: string): Event[] {
  const out: Event[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const event = mapping(JSON.parse(line));
      if (event !== null) out.push(event);
    } catch {
      // Not an event: OpenCode was still writing it, or another program printed the line.
    }
  }
  return out;
}

/** Whether a line that claims to be JSON could not be read as an event. */
function unreadableEvent(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    return mapping(JSON.parse(trimmed)) === null;
  } catch (error) {
    swallow(error, "an OpenCode event line did not read as JSON");
    return true;
  }
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/** Token counts for one step, or `null` when any token field is missing or invalid. */
function stepTokens(part: Event | null): OpenCodeTokens | null {
  const tokens = mapping(part?.tokens);
  const cache = mapping(tokens?.cache);
  const input = count(tokens?.input);
  const output = count(tokens?.output);
  const reasoning = count(tokens?.reasoning);
  const read = count(cache?.read);
  const write = count(cache?.write);
  if (
    input === null ||
    output === null ||
    reasoning === null ||
    read === null ||
    write === null
  )
    return null;
  return { input, output, reasoning, cache: { read, write } };
}

/** The most of one unfinished line the collector holds; a finished step or an error event is far shorter. */
const LINE_CHARS = 1024 * 1024;
/** How much of an overlong line's opening is kept to name its type. */
const HEAD_CHARS = 256;

/** Counts top-level `type` fields while an oversized JSON line is discarded. */
function topLevelTypes() {
  const scanner: TypeScanner = {
    depth: 0,
    expectingKey: false,
    inString: false,
    candidate: false,
    string: "",
    escaped: false,
    count: 0,
  };

  return {
    write(text: string) {
      for (const character of text) {
        if (scanner.inString) {
          readTypeScannerString(scanner, character);
          continue;
        }
        readTypeScannerStructure(scanner, character);
      }
    },
    duplicated() {
      return scanner.count > 1;
    },
  };
}
/** Whether an event line too long to hold could carry usage or a refusal; a line that is not JSON carries neither. */
function overlongMatters(head: string): boolean {
  const trimmed = head.trimStart();
  if (trimmed === "") return true;
  const type = /^\{\s*"type"\s*:\s*"([^"\\]*)"/.exec(trimmed)?.[1];
  return type === undefined || type === "step_finish" || type === "error";
}

/** The sum of finished steps' usage. */
function stepSum() {
  const tokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  let cost = 0;
  let unpricedInput = 0;
  let unpricedOutput = 0;
  let tokensComplete = true;
  let costComplete = true;
  let steps = 0;
  let pricedSteps = 0;

  const tokenTotals = () => {
    const input = tokens.input + tokens.cache.read + tokens.cache.write;
    const output = tokens.output + tokens.reasoning;
    const finite =
      Number.isFinite(input) &&
      Number.isFinite(output) &&
      Number.isFinite(tokens.input) &&
      Number.isFinite(tokens.output) &&
      Number.isFinite(tokens.reasoning) &&
      Number.isFinite(tokens.cache.read) &&
      Number.isFinite(tokens.cache.write);
    return { input, output, finite };
  };

  const incompleteTotal = (
    readable: boolean,
    input: number,
    output: number,
    finite: boolean,
  ): HarnessUsage | null => {
    if (!Number.isFinite(cost) || cost <= 0) return null;
    return {
      inputTokens: finite ? input : 0,
      outputTokens: finite ? output : 0,
      model: null,
      costUsd: null,
      partlyReported: {
        costUsd: cost,
        unpricedInputTokens: null,
        unpricedOutputTokens: null,
      },
      ...(readable && tokensComplete && finite
        ? {
            tokens: {
              input: tokens.input,
              cacheWrite: tokens.cache.write,
              cacheRead: tokens.cache.read,
              output,
            },
          }
        : {}),
    };
  };

  return {
    add(part: Event | null) {
      steps++;
      const step = stepTokens(part);
      const reported = count(part?.cost);
      if (reported === null) costComplete = false;
      else cost += reported;
      if (step === null) {
        tokensComplete = false;
        return;
      }
      tokens.input += step.input;
      tokens.output += step.output;
      tokens.reasoning += step.reasoning;
      tokens.cache.read += step.cache.read;
      tokens.cache.write += step.cache.write;
      const input = step.input + step.cache.read + step.cache.write;
      const output = step.output + step.reasoning;
      if (reported === null || (reported === 0 && input + output > 0)) {
        unpricedInput += input;
        unpricedOutput += output;
        return;
      }
      pricedSteps++;
    },
    /**
     * `null` when no step finished or an incomplete/unreadable stream reported
     * no positive cost; otherwise the whole usage, or `costUsd: null` with
     * `partlyReported` when only some steps were priced or some step or event
     * could not be read.
     */
    total(readable = true): HarnessUsage | null {
      if (steps === 0) return null;
      const { input, output, finite } = tokenTotals();
      if (
        !readable ||
        !tokensComplete ||
        !costComplete ||
        !finite ||
        !Number.isFinite(cost)
      )
        return incompleteTotal(readable, input, output, finite);
      const whole = {
        inputTokens: input,
        outputTokens: output,
        model: null,
        tokens: {
          input: tokens.input,
          cacheWrite: tokens.cache.write,
          cacheRead: tokens.cache.read,
          output,
        },
      };
      if (pricedSteps === steps) return { ...whole, costUsd: cost };
      if (pricedSteps === 0) return { ...whole, costUsd: null };
      return {
        ...whole,
        costUsd: null,
        partlyReported: {
          costUsd: cost,
          unpricedInputTokens: unpricedInput,
          unpricedOutputTokens: unpricedOutput,
        },
      };
    },
    diagnostic(readable: boolean) {
      const { finite } = tokenTotals();
      return {
        steps,
        tokens:
          readable && steps > 0 && tokensComplete && finite ? tokens : null,
        costUsd:
          readable && steps > 0 && costComplete && pricedSteps === steps
            ? count(cost)
            : null,
      };
    },
  };
}

function errorText(event: Event): OpenCodeDiagnosticEvents["error"] {
  const error = mapping(event.error);
  const data = mapping(error?.data);
  const message = data?.message ?? error?.message;
  const name = error?.type ?? error?.name;
  return {
    name: typeof name === "string" ? name : null,
    message: typeof message === "string" ? message : null,
  };
}

/** Accumulates finished-step usage without retaining an OpenCode event stream. */
export function openCodeUsageCollector() {
  const sum = stepSum();
  let readable = true;
  let remainder = "";
  // The opening of an overlong line being skipped to its end; `null` when none is.
  let skipping: string | null = null;
  let skippedTypes: ReturnType<typeof topLevelTypes> | null = null;
  let refusal: ProviderRefusal | null = null;
  let sessionID: string | null = null;
  let error: OpenCodeDiagnosticEvents["error"] = null;

  const overlong = (head: string) => {
    if (overlongMatters(head)) readable = false;
  };

  const read = (line: string) => {
    if (unreadableEvent(line)) {
      readable = false;
      return;
    }
    const event = events(line)[0];
    if (
      sessionID === null &&
      typeof event?.sessionID === "string" &&
      SESSION.test(event.sessionID)
    )
      sessionID = event.sessionID;
    if (event?.type === "error") {
      refusal = classifyProviderRefusal(line, currentMs()) ?? refusal;
      error = errorText(event);
      return;
    }
    if (event?.type === "step_finish") sum.add(mapping(event.part));
  };

  return {
    write(chunk: string) {
      const resume = finishSkippedLine(chunk, skipping, skippedTypes, overlong);
      if (resume.unreadable) readable = false;
      skipping = resume.skipping;
      skippedTypes = resume.types;
      if (resume.remaining === null) return;
      const text = resume.remaining;
      const lines = `${remainder}${text}`.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines)
        if (readCompletedLine(line, read, overlong)) readable = false;
      if (remainder.length > LINE_CHARS) {
        skipping = remainder.slice(0, HEAD_CHARS);
        skippedTypes = topLevelTypes();
        skippedTypes.write(remainder);
        remainder = "";
      }
    },
    /** How many characters of an unfinished line it holds. */
    held(): number {
      return remainder.length + (skipping?.length ?? 0);
    },
    finish(): HarnessUsage | null {
      if (skipping !== null) {
        if (skippedTypes?.duplicated()) readable = false;
        else overlong(skipping);
      } else if (remainder !== "") read(remainder);
      skipping = null;
      skippedTypes = null;
      remainder = "";
      return sum.total(readable);
    },
    refusal() {
      return refusal;
    },
    diagnostic(): OpenCodeDiagnosticEvents {
      return { sessionID, ...sum.diagnostic(readable), error };
    },
  };
}

function readCompletedLine(
  line: string,
  read: (line: string) => void,
  overlong: (head: string) => void,
): boolean {
  if (line.length <= LINE_CHARS) {
    read(line);
    return false;
  }
  const types = topLevelTypes();
  types.write(line);
  if (types.duplicated()) return true;
  overlong(line.slice(0, HEAD_CHARS));
  return false;
}

function finishSkippedLine(
  chunk: string,
  skipping: string | null,
  types: ReturnType<typeof topLevelTypes> | null,
  overlong: (head: string) => void,
): {
  remaining: string | null;
  skipping: string | null;
  types: ReturnType<typeof topLevelTypes> | null;
  unreadable: boolean;
} {
  if (skipping === null)
    return { remaining: chunk, skipping, types, unreadable: false };
  const end = chunk.indexOf("\n");
  types?.write(end === -1 ? chunk : chunk.slice(0, end));
  if (end === -1)
    return { remaining: null, skipping, types, unreadable: false };
  if (types?.duplicated())
    return {
      remaining: chunk.slice(end + 1),
      skipping: null,
      types: null,
      unreadable: true,
    };
  overlong(skipping);
  return {
    remaining: chunk.slice(end + 1),
    skipping: null,
    types: null,
    unreadable: false,
  };
}

/** The longest escaped spelling of a top-level key that the recognizer retains. */
const KEY_CHARS = 32;

function retainedKey(value: string, character: string): string {
  return (value + character).slice(0, KEY_CHARS);
}

type TypeScanner = {
  depth: number;
  expectingKey: boolean;
  inString: boolean;
  candidate: boolean;
  string: string;
  escaped: boolean;
  count: number;
};

function readTypeScannerString(scanner: TypeScanner, character: string): void {
  if (scanner.candidate)
    scanner.string = retainedKey(scanner.string, character);
  if (scanner.escaped) {
    scanner.escaped = false;
    return;
  }
  if (character === "\\") {
    scanner.escaped = true;
    return;
  }
  if (character !== '"') return;
  if (scanner.candidate) {
    try {
      if (JSON.parse(scanner.string) === "type") scanner.count++;
    } catch {
      // An incomplete or invalid field cannot prove a duplicate.
    }
  }
  scanner.inString = false;
  scanner.candidate = false;
  scanner.string = "";
}

function readTypeScannerStructure(
  scanner: TypeScanner,
  character: string,
): void {
  if (character === "{") {
    scanner.depth++;
    if (scanner.depth === 1) scanner.expectingKey = true;
    return;
  }
  if (character === "}") {
    if (scanner.depth === 1) scanner.expectingKey = false;
    scanner.depth--;
    return;
  }
  if (character === "," && scanner.depth === 1) {
    scanner.expectingKey = true;
    return;
  }
  if (character === '"') startTypeScannerString(scanner, character);
}

function startTypeScannerString(scanner: TypeScanner, character: string): void {
  scanner.inString = true;
  scanner.candidate = scanner.depth === 1 && scanner.expectingKey;
  scanner.string = scanner.candidate ? character : "";
  scanner.expectingKey = false;
}

/** Whether this line reports model output or a completed model request. */
export function openCodeModelResponded(line: string): boolean {
  return events(line).some(
    ({ type }) =>
      type === "step_finish" ||
      type === "text" ||
      type === "reasoning" ||
      type === "tool_use",
  );
}

/** What a pass's printed events (one pass's or several, joined by newlines) report it used: the sum of its steps. */
export function openCodeUsage(
  text: string,
): Outcome<HarnessUsage, NotSupplied> {
  const unreadable = text.split("\n").some(unreadableEvent);
  const sum = stepSum();
  for (const event of events(text))
    if (event.type === "step_finish") sum.add(mapping(event.part));
  const total = sum.total(!unreadable);
  if (total !== null) return ok(total);
  return unreadable
    ? failed("not-supplied", "the pass printed unreadable JSON event usage")
    : failed("not-supplied", "the pass printed incomplete finished-step usage");
}

const CLASS_OF_REFUSAL = {
  "rate-limited": "rate-limited",
  "too-costly": "too-costly",
  unauthorized: "auth",
} as const satisfies Record<string, StopClass>;

// OpenCode 2.4.4 reports input cancellation as a generic error. Match its
// message prefix and leave unrecognized errors to the generic classifier.
// Only report known tool titles because request titles can contain arbitrary text.
const INPUT_REQUEST = "Cancelled a request for input this run cannot answer: ";
const KNOWN_INPUT_REQUESTS = new Set(["Web Search", "Web Fetch", "Question"]);

/** The tool an error event's type and message name, or `null` for any other event. */
function permissionTool(type: unknown, message: unknown): string | null {
  if (type !== "error" || typeof message !== "string") return null;
  if (!message.startsWith(INPUT_REQUEST)) return null;
  const tool = message.slice(INPUT_REQUEST.length);
  return KNOWN_INPUT_REQUESTS.has(tool) ? tool : "an OpenCode tool";
}

function openCodePermissionRequestIn(output: string): string | null {
  for (const event of events(output)) {
    const tool = permissionTool(event.type, mapping(event.error)?.message);
    if (tool !== null) return tool;
  }
  return null;
}

/** How much of one event field the scanner retains; the prefix and a tool title are far shorter. */
const SCAN_FIELD_CHARS = 1024;

/**
 * How many open objects and arrays the scanner keeps a frame for. It reads
 * only the first two levels; deeper ones are counted, not kept.
 */
const SCAN_FRAMES = 8;

/** What one JSON escape's letter stands for; `u` is read separately. */
const SCAN_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

interface ScanFrame {
  object: boolean;
  key: string | null;
  error: boolean;
}

interface ScanState {
  frames: ScanFrame[];
  /** Open objects and arrays deeper than the kept frames. */
  deeper: number;
  type: string | null;
  message: string | null;
  found: string | null;
  inString: boolean;
  escaped: boolean;
  /** The hex digits of a `\u` escape read so far, or `null` outside one. */
  unicode: string | null;
  isKey: boolean;
  expectKey: boolean;
  field: string;
}

function freshScan(): ScanState {
  return {
    frames: [],
    deeper: 0,
    type: null,
    message: null,
    found: null,
    inString: false,
    escaped: false,
    unicode: null,
    isKey: false,
    expectKey: false,
    field: "",
  };
}

function scanTop(state: ScanState): ScanFrame | undefined {
  return state.frames[state.frames.length - 1];
}

/** How many objects and arrays are open, kept or counted. */
function scanDepth(state: ScanState): number {
  return state.frames.length + state.deeper;
}

function resetScanLine(state: ScanState): void {
  state.frames = [];
  state.deeper = 0;
  state.type = null;
  state.message = null;
  state.inString = false;
  state.escaped = false;
  state.unicode = null;
  state.isKey = false;
  state.expectKey = false;
  state.field = "";
}

function appendScanField(state: ScanState, character: string): void {
  if (state.field.length < SCAN_FIELD_CHARS) state.field += character;
}

function finishScanString(state: ScanState): void {
  const value = state.field;
  state.field = "";
  if (state.isKey) {
    const frame = scanTop(state);
    if (frame !== undefined) frame.key = value;
    state.isKey = false;
    state.expectKey = false;
    return;
  }
  if (scanDepth(state) === 1 && scanTop(state)?.key === "type")
    state.type = value;
  else if (
    scanDepth(state) === 2 &&
    scanTop(state)?.error === true &&
    scanTop(state)?.key === "message"
  )
    state.message = value;
  const tool = permissionTool(state.type, state.message);
  if (tool !== null) state.found = tool;
}

/** Decode a `\u` escape's four hex digits as `JSON.parse` does; a malformed one, which JSON rejects, keeps the character it stopped at. */
function scanUnicodeCharacter(state: ScanState, character: string): void {
  const digits = `${state.unicode ?? ""}${character}`;
  if (!/^[0-9a-fA-F]+$/.test(digits)) {
    state.unicode = null;
    scanStringCharacter(state, character);
    return;
  }
  if (digits.length < 4) {
    state.unicode = digits;
    return;
  }
  state.unicode = null;
  appendScanField(state, String.fromCharCode(Number.parseInt(digits, 16)));
}

function scanStringCharacter(state: ScanState, character: string): void {
  if (state.unicode !== null) {
    scanUnicodeCharacter(state, character);
    return;
  }
  if (state.escaped) {
    state.escaped = false;
    if (character === "u") state.unicode = "";
    else appendScanField(state, SCAN_ESCAPES[character] ?? character);
    return;
  }
  if (character === "\\") {
    state.escaped = true;
    return;
  }
  if (character === '"') {
    state.inString = false;
    finishScanString(state);
    return;
  }
  appendScanField(state, character);
}

function openScanString(state: ScanState): void {
  state.inString = true;
  state.escaped = false;
  state.unicode = null;
  state.field = "";
  state.isKey =
    state.deeper === 0 && scanTop(state)?.object === true && state.expectKey;
}

/** Keep a frame for a shallow opening; count a deeper one. */
function pushScanFrame(state: ScanState, frame: ScanFrame): void {
  if (state.deeper > 0 || state.frames.length >= SCAN_FRAMES) state.deeper += 1;
  else state.frames.push(frame);
}

function closeScanFrame(state: ScanState): void {
  if (state.deeper > 0) state.deeper -= 1;
  else state.frames.pop();
}

function openScanObject(state: ScanState): void {
  const parent = scanTop(state);
  pushScanFrame(state, {
    object: true,
    key: null,
    error: state.frames.length === 1 && parent?.key === "error",
  });
  state.expectKey = true;
}

function readScanCharacter(state: ScanState, character: string): void {
  if (state.inString) {
    scanStringCharacter(state, character);
    return;
  }
  if (character === "\n") {
    resetScanLine(state);
    return;
  }
  if (character === '"') {
    openScanString(state);
    return;
  }
  if (character === "{") {
    openScanObject(state);
    return;
  }
  if (character === "[") {
    pushScanFrame(state, { object: false, key: null, error: false });
    state.expectKey = false;
    return;
  }
  if (character === "}" || character === "]") {
    closeScanFrame(state);
    return;
  }
  if (character === ",") {
    if (scanTop(state)?.object === true) state.expectKey = true;
    return;
  }
  if (character === ":") state.expectKey = false;
}

/**
 * A bounded streaming reader for the permission request in a pass's printed
 * events. OpenCode writes one JSON object per line, and an error event can
 * carry a large field (a response body, a long title), so this scans the object
 * as it arrives instead of retaining the line: it keeps only the top-level
 * `type` and the `error.message` string, each capped, plus the key path it
 * needs to find them.
 */
export function openCodePermissionRequestScanner(): PermissionRequestScanner {
  const state = freshScan();
  return {
    write(piece) {
      for (const character of piece) readScanCharacter(state, character);
    },
    request() {
      return state.found;
    },
  };
}

/**
 * An exit and the pass's printed events as a failure class: `ok` for exit
 * 0, `timeout` for a pass a signal stopped (the deadline's kill), the
 * provider's refusal its error event reports (HTTP 429, 402, 401, an
 * entitlement refused or an allowance spent), else `failure`.
 */
export function openCodeStop(
  code: number | null,
  output: string,
): Outcome<StopClass, NotSupplied> {
  const refusal =
    code === 0 || code === null ? null : classifyProviderRefusal(output, 0);
  if (refusal !== null || code === 0 || code === null)
    return ok(openCodeStopClass(code, refusal));
  return ok(
    openCodePermissionRequestIn(output) === null
      ? "failure"
      : "permission-required",
  );
}

/** Classify a stage using the refusal already read by the streaming collector. */
function openCodeStopClass(
  code: number | null,
  refusal: ProviderRefusal | null,
): Exclude<StopClass, "permission-required"> {
  if (code === 0) return "ok";
  if (code === null) return "timeout";
  return refusal === null ? "failure" : CLASS_OF_REFUSAL[refusal.class];
}
