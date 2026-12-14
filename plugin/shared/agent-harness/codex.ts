/**
 * Codex behind the agent-harness interface (`port.ts`).
 *
 * A headless pass is `codex exec <prompt>`: the bypass only on a host that
 * opted in to it (`drive.codex_bypass`), then the host's
 * `drive.codex_pass_args`, kept on the launch record at admission, then the
 * model (`-m`) and effort (its `model_reasoning_effort` setting). Codex runs
 * a skill the prompt names, so its prompt names the skill before the
 * invocation. It mints its own session id and prints it at its start. A
 * launch sets the account's directory in `CODEX_HOME`; Codex marks its
 * sessions with variables named `CODEX_…`. Its walls are read by drive-pr's
 * Codex quota adapter, keyed `codex`.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isMapping } from "../config-layers.ts";
import { errnoCode, swallow } from "../errors.ts";
import { failed } from "../outcome.ts";
import { isoFromMs, parseMs } from "../time.ts";
import { resolved, tokenFingerprint, unresolved } from "./account-identity.ts";
import { CodexLineage, codexRolloutSessionId } from "./codex-lineage.ts";
import { namedSkillPrompt, routeWords } from "./route-words.ts";
import { codexUsage, codexUsageBySource } from "./transcript-usage.ts";
import { codexSessionFiles } from "./session-files.ts";
import { codexTelemetryReader } from "./session-telemetry.ts";
import { readCodexQuotaWindows } from "./codex-quota-windows.ts";
import { jwtClaims } from "./codex-login.ts";
import type {
  AccountIdentity,
  AgentHarness,
  HarnessCapabilities,
  HarnessEnvironment,
  InteractiveRequest,
  PassRequest,
  SubagentTranscript,
  TranscriptQuery,
} from "./port.ts";
import { CODEX_RUNTIME } from "./port.ts";

const NAME = "codex";
export const CODEX_NAME = NAME;

type Env = Record<string, string | undefined>;

/** The words Codex's command line runs without a sandbox and without asking. */
export const CODEX_BYPASS = "--dangerously-bypass-approvals-and-sandbox";

const DAY_MS = 86_400_000;
/** The most rollouts of one day a transcript search reads. */
const SEARCH_ENTRIES = 5000;
/** Separate bound for `archived_sessions/`, which accumulates across days. */
const ARCHIVED_ENTRIES = 50_000;
/** The chunk size, byte ceiling and line ceiling when scanning a rollout's head for `session_meta` lineage. */
const HEAD_CHUNK = 32 * 1024;
const HEAD_BYTES = 256 * 1024;
const MAX_HEAD_LINES = 16;
const SESSION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `$CODEX_HOME/auth.json`, or `~/.codex/auth.json` when unset: the same override the quota adapter's `sessions/` read honours. */
function effectiveCodexAuthPath(env: Env): string {
  const codexHome = env.CODEX_HOME;
  return codexHome !== undefined && codexHome !== ""
    ? join(codexHome, "auth.json")
    : join(homedir(), ".codex", "auth.json");
}

/** The `email` claim of a JWT's payload, read and never verified: a display label, not an authorization decision. */
function jwtEmailClaim(token: string): string | null {
  const email = jwtClaims(token)?.email;
  return typeof email === "string" && email !== "" ? email : null;
}

/**
 * The Codex identity from `$CODEX_HOME/auth.json`'s `tokens.id_token` (a JWT
 * with an `email` claim), else `tokens.account_id`. `OPENAI_API_KEY` in the
 * environment is API billing against the key's owner and wins; so does a key
 * `codex login --with-api-key` persisted (`auth_mode: apikey`), which writes
 * no `tokens` at all.
 */
function accountIdentity(env: Env): AccountIdentity {
  const apiKey = env.OPENAI_API_KEY ?? "";
  if (apiKey !== "")
    return resolved(
      NAME,
      `api-key:${tokenFingerprint(apiKey)}`,
      "OPENAI_API_KEY",
    );
  const path = effectiveCodexAuthPath(env);
  const auth = readAuth(path);
  return "unresolved" in auth
    ? auth.unresolved
    : authIdentity(path, auth.value);
}

const PROVENANCE = "CODEX_HOME auth.json";

/** `auth.json` read and parsed, or the identity that says why it could not be. */
function readAuth(
  path: string,
): { value: unknown } | { unresolved: AccountIdentity } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {
      unresolved: unresolved(NAME, PROVENANCE, `${path} could not be read`),
    };
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return {
      unresolved: unresolved(NAME, PROVENANCE, `${path} did not parse as JSON`),
    };
  }
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The identity a parsed `auth.json` names: a persisted key, the id token's email, else the account id. */
function authIdentity(path: string, parsed: unknown): AccountIdentity {
  const auth = mapping(parsed);
  const persistedKey = auth?.OPENAI_API_KEY;
  if (
    auth?.auth_mode === "apikey" &&
    typeof persistedKey === "string" &&
    persistedKey !== ""
  )
    return resolved(
      NAME,
      `api-key:${tokenFingerprint(persistedKey)}`,
      `${PROVENANCE} (auth_mode: apikey)`,
    );
  const tokens = mapping(auth?.tokens);
  const idToken = tokens?.id_token;
  const email = typeof idToken === "string" ? jwtEmailClaim(idToken) : null;
  if (email !== null) return resolved(NAME, email, PROVENANCE);
  const accountId = tokens?.account_id;
  if (typeof accountId === "string" && accountId !== "")
    return resolved(
      NAME,
      accountId,
      `${PROVENANCE} (account_id — no email claim)`,
    );
  return unresolved(
    NAME,
    PROVENANCE,
    `${path} carries no id_token email claim or account_id`,
  );
}

/** The escape character a terminal's color codes start with. */
const ESC = String.fromCharCode(27);

/** `text` without a terminal's color codes. */
function withoutColor(text: string): string {
  return text
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*m/, "")))
    .join("");
}

function threadId(line: string): string | null {
  if (!line.startsWith("{") || !line.includes('"thread.started"')) return null;
  try {
    const event: unknown = JSON.parse(line);
    return isMapping(event) &&
      event.type === "thread.started" &&
      typeof event.thread_id === "string"
      ? event.thread_id
      : null;
  } catch (error) {
    swallow(error, "Codex's startup event does not read as JSON");
    return null;
  }
}

/** The session id from Codex's text header (`session id: …`) or its JSON startup event. */
export function codexSessionIn(text: string | undefined): string | null {
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = withoutColor(raw).trim();
    const id = /^session id:\s*(\S+)$/i.exec(line)?.[1] ?? threadId(line);
    if (id !== null && SESSION.test(id)) return id.toLowerCase();
  }
  return null;
}

/** Codex's rollout of the session, in the day directories around when the run was made. */
function transcript(query: TranscriptQuery): string | null {
  const suffix = `-${query.session}.jsonl`;
  for (const offset of [0, -1, 1]) {
    const [year, month, day] = isoFromMs(query.startedMs + offset * DAY_MS)
      .slice(0, 10)
      .split("-") as [string, string, string];
    const dir = join(query.configDir, "sessions", year, month, day);
    let found: string | null = null;
    let entries = 0;
    query.walk(dir, (entry) => {
      if (++entries > SEARCH_ENTRIES) return false;
      if (entry.isFile() && entry.name.endsWith(suffix))
        found = join(dir, entry.name);
      return found === null;
    });
    if (found !== null) return found;
  }
  return null;
}

interface CandidateDir {
  dir: string;
  /** Skip files whose `mtimeMs` predates this threshold (`null` inspects every file). */
  sinceMs: number | null;
  maxEntries: number;
}

/** Directories where a session's Codex subagent rollouts may live: its day, the next UTC day (for passes crossing midnight), and recent entries in `archived_sessions`. */
function codexSubagentDirs(path: string): CandidateDir[] {
  const dayDir = dirname(path);
  const monthDir = dirname(dayDir);
  const yearDir = dirname(monthDir);
  const sessionsDir = dirname(yearDir);
  const year = basename(yearDir);
  const month = basename(monthDir);
  const day = basename(dayDir);
  if (
    basename(sessionsDir) === "sessions" &&
    /^\d{4}$/.test(year) &&
    /^\d{2}$/.test(month) &&
    /^\d{2}$/.test(day)
  ) {
    const baseMs = parseMs(`${year}-${month}-${day}T00:00:00.000Z`);
    if (Number.isFinite(baseMs)) {
      const [ny, nm, nd] = isoFromMs(baseMs + DAY_MS)
        .slice(0, 10)
        .split("-") as [string, string, string];
      return [
        { dir: dayDir, sinceMs: null, maxEntries: SEARCH_ENTRIES },
        {
          dir: join(sessionsDir, ny, nm, nd),
          sinceMs: null,
          maxEntries: SEARCH_ENTRIES,
        },
        {
          dir: join(dirname(sessionsDir), "archived_sessions"),
          sinceMs: baseMs - DAY_MS,
          maxEntries: ARCHIVED_ENTRIES,
        },
      ];
    }
  }
  return [{ dir: dayDir, sinceMs: null, maxEntries: SEARCH_ENTRIES }];
}

/** Feed one complete rollout line into `lineage`; returns `false` when a `session_meta` line does not parse as JSON. */
function feedLineageLine(lineage: CodexLineage, line: string): boolean {
  if (!line.includes('"session_meta"')) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    swallow(error, "a rollout's session_meta line did not parse as JSON");
    return false;
  }
  const record = mapping(parsed);
  const payload = mapping(record?.payload);
  if (record?.type === "session_meta" && payload !== undefined)
    lineage.meta(payload);
  return true;
}

/** Feed every newline-terminated line in `buf` into `lineage`, returning the trailing bytes and whether parsing stayed valid. */
function drainCompleteLines(
  buf: Buffer,
  lineage: CodexLineage,
  state: { linesSeen: number },
): { rest: Buffer; ok: boolean } {
  let cursor = 0;
  while (state.linesSeen < MAX_HEAD_LINES && lineage.parent === null) {
    const nl = buf.indexOf(10, cursor);
    if (nl === -1) break;
    const line = buf.subarray(cursor, nl).toString("utf8");
    cursor = nl + 1;
    state.linesSeen++;
    if (!feedLineageLine(lineage, line))
      return { rest: Buffer.alloc(0), ok: false };
  }
  return { rest: buf.subarray(cursor), ok: true };
}

/** Scan an open rollout's opening lines incrementally up to `HEAD_BYTES` or `MAX_HEAD_LINES`; `null` on torn or oversized `session_meta`. */
function scanRolloutHead(fd: number): CodexLineage | null {
  const lineage = new CodexLineage();
  const state = { linesSeen: 0 };
  let pending: Buffer = Buffer.alloc(0);
  let filled = 0;
  let eof = false;
  while (
    filled < HEAD_BYTES &&
    state.linesSeen < MAX_HEAD_LINES &&
    lineage.parent === null
  ) {
    const piece = Buffer.alloc(Math.min(HEAD_CHUNK, HEAD_BYTES - filled));
    const n = readSync(fd, piece, 0, piece.length, filled);
    if (n <= 0) {
      eof = true;
      break;
    }
    filled += n;
    const chunk = piece.subarray(0, n);
    const buf = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    const drained = drainCompleteLines(buf, lineage, state);
    if (!drained.ok) return null;
    pending = drained.rest;
  }
  if (eof && pending.length > 0 && state.linesSeen < MAX_HEAD_LINES) {
    if (!feedLineageLine(lineage, pending.toString("utf8"))) return null;
    state.linesSeen++;
  }
  // Opening line exceeded HEAD_BYTES without a newline: fail closed instead of dropping a potential subagent.
  if (!eof && state.linesSeen === 0 && pending.length > 0) return null;
  return lineage;
}

/** Lineage and role extracted from a Codex rollout's opening `session_meta` lines; `"gone"` if vanished, `null` on read or parse error. */
function readRolloutLineage(
  file: string,
):
  | { own: string | null; parent: string | null; role: string | null }
  | "gone"
  | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const lineage = scanRolloutHead(fd);
    return lineage === null
      ? null
      : { own: lineage.own, parent: lineage.parent, role: lineage.role };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "gone";
    swallow(error, `could not read Codex rollout ${file} for subagent lineage`);
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (error) {
        swallow(error, `could not close Codex rollout ${file}`);
      }
    }
  }
}

interface SubagentCandidate {
  path: string;
  own: string | null;
  parent: string;
  role: string | null;
}

/** Check whether `file` is recent enough for `sinceMs`; `"skip"` for older or vanished files, `null` on stat error. */
function withinArchiveWindow(
  file: string,
  sinceMs: number | null,
): "check" | "skip" | null {
  if (sinceMs === null) return "check";
  try {
    return statSync(file).mtimeMs >= sinceMs ? "check" : "skip";
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "skip";
    swallow(error, `could not stat Codex rollout ${file}`);
    return null;
  }
}

/** Inspect one sibling rollout file; returns `false` only on a read or parse error that must abort the listing. */
function inspectSiblingRollout(
  file: string,
  fileSession: string | null,
  sinceMs: number | null,
  candidates: SubagentCandidate[],
): boolean {
  const window = withinArchiveWindow(file, sinceMs);
  if (window === "skip") return true;
  if (window === null) return false;
  const meta = readRolloutLineage(file);
  if (meta === "gone") return true;
  if (meta === null) return false;
  if (meta.parent !== null)
    candidates.push({
      path: file,
      own: meta.own ?? fileSession,
      parent: meta.parent,
      role: meta.role,
    });
  return true;
}

/** Inspect candidate directories for sibling rollouts declaring a parent; `null` when any read or bound fails. */
function collectSubagentCandidates(
  path: string,
  parentId: string,
  walk: TranscriptQuery["walk"],
): SubagentCandidate[] | null {
  const seenFiles = new Set<string>([path]);
  const candidates: SubagentCandidate[] = [];
  for (const { dir, sinceMs, maxEntries } of codexSubagentDirs(path)) {
    let entries = 0;
    let failedRead = false;
    const whole = walk(dir, (entry) => {
      if (++entries > maxEntries) {
        failedRead = true;
        return false;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return true;
      const file = join(dir, entry.name);
      const fileSession = codexRolloutSessionId(entry.name);
      if (seenFiles.has(file) || fileSession === parentId) return true;
      seenFiles.add(file);
      if (!inspectSiblingRollout(file, fileSession, sinceMs, candidates)) {
        failedRead = true;
        return false;
      }
      return true;
    });
    if (!whole || failedRead) return null;
  }
  return candidates;
}

/** Resolve all direct and transitive subagent rollouts rooted at `parentId`, deduplicated by session id. */
function resolveSubagentTree(
  parentId: string,
  candidates: readonly SubagentCandidate[],
): SubagentTranscript[] {
  const belonging = new Set<string>([parentId]);
  const usedIds = new Set<string>([parentId]);
  const kept: SubagentTranscript[] = [];
  const remaining = new Set(candidates);
  let added = true;
  while (added) {
    added = false;
    for (const candidate of remaining) {
      if (!belonging.has(candidate.parent)) continue;
      remaining.delete(candidate);
      added = true;
      if (candidate.own !== null) {
        if (usedIds.has(candidate.own)) continue;
        usedIds.add(candidate.own);
        belonging.add(candidate.own);
      }
      kept.push({ path: candidate.path, role: candidate.role });
    }
  }
  return kept.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The rollouts of the session's Codex subagents: sibling rollouts whose
 * `session_meta` links back to the session (directly or transitively through
 * another subagent), with each subagent's normalized role where recorded.
 * `null` when any directory or rollout could not be inspected whole.
 */
function subagentTranscripts(
  path: string,
  walk: TranscriptQuery["walk"],
): SubagentTranscript[] | null {
  const parentId = codexRolloutSessionId(basename(path));
  if (parentId === null) return [];
  const candidates = collectSubagentCandidates(path, parentId, walk);
  return candidates === null ? null : resolveSubagentTree(parentId, candidates);
}

function model(value: string): string[] {
  return ["-m", value];
}

function effort(value: string): string[] {
  return ["-c", `model_reasoning_effort="${value}"`];
}

function route(request: {
  model?: string | null;
  effort?: string | null;
}): string[] {
  return routeWords(request, model, effort);
}

/** Environment variable handing a drive's pass runner the per-launch forwarder URL for a Codex compatible profile without placing its token in CLI logs. */
export const CODEX_PROFILE_BASE_URL_ENV = "JIG_CODEX_PROFILE_BASE_URL";

/** The dedicated provider for a machine-pinned Responses endpoint. */
export function codexResponsesConfig(baseUrl: string): string {
  return [
    'model_provider = "jig-profile"',
    "",
    "[model_providers.jig-profile]",
    'name = "Jig provider profile"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "responses"',
    "",
  ].join("\n");
}

/** Override the managed provider profile's base URL for one Codex launch without mutating `config.toml`. */
export function withCodexProfileBaseUrl(
  argv: readonly string[],
  baseUrl: string,
): string[] {
  const override = [
    "-c",
    'model_provider="jig-profile"',
    "-c",
    `model_providers.jig-profile.base_url=${JSON.stringify(baseUrl)}`,
  ];
  if (argv.length < 2) return [...argv, ...override];
  const at = argv.length - 1;
  return [...argv.slice(0, at), ...override, ...argv.slice(at)];
}

const environment: HarnessEnvironment = {
  directoryVariable: "CODEX_HOME",
  accountVariables: (configDir) => ({ CODEX_HOME: configDir }),
  launchUnset: [],
  providerPin: () => null,
  providerPinFiles: () => null,
  credentialVariables: ["OPENAI_API_KEY"],
  isSessionMarker: (variable) => variable.startsWith("CODEX_"),
  sessionMarkers: (configDir) => ({ CODEX_HOME: configDir }),
  sessionStores: ["sessions", "archived_sessions", "history.jsonl", "log"],
};

const capabilities: HarnessCapabilities = {
  sessionId: "printed",
  turnCap: false,
  bypassOptIn: true,
  hostArgsAt: "admission",
  subscriptionLogin: true,
  signInProbe: false,
  backgroundTasks: false,
  subagents: true,
  hooks: true,
  slashCommands: false,
  permissionModes: false,
  structuredQuestion: false,
  usage: true,
  classifyStop: false,
  telemetry: true,
  readOnlySandbox: true,
  quotaWindows: true,
};

const NOT_SUPPLIED = (operation: string) =>
  failed(
    "not-supplied" as const,
    `Codex's ${operation} is not read yet: no caller needs it`,
  );

export const codex: AgentHarness = {
  name: NAME,
  label: "Codex",
  program: "codex",
  runtime: CODEX_RUNTIME,
  identify: () => ({
    name: NAME,
    label: "Codex",
    program: "codex",
    runtime: CODEX_RUNTIME,
    versions: null,
  }),
  passCommand: (request: PassRequest) => [
    "codex",
    "exec",
    ...(request.bypass === true ? [CODEX_BYPASS] : []),
    ...(request.hostArgs ?? []),
    ...route(request),
    request.prompt,
  ],
  interactiveCommand: (request: InteractiveRequest) => [
    "codex",
    ...route(request),
    request.prompt,
  ],
  resumeCommand: (session) => ["codex", "resume", session],
  skillPrompt: namedSkillPrompt,
  model,
  effort,
  modelFlags: ["--model", "-m"],
  withModel: (argv, value) => {
    const at = argv[1] === "exec" ? 2 : 1;
    return [...argv.slice(0, at), ...model(value), ...argv.slice(at)];
  },
  environment,
  accountIdentity,
  wallReader: NAME,
  sessionIdIn: codexSessionIn,
  transcript,
  subagentTranscripts,
  usage: codexUsage,
  usageBySource: codexUsageBySource,
  classifyStop: () => NOT_SUPPLIED("stop classification"),
  capabilities,
  telemetry: {
    sessionFiles: (configDir, sinceMs, walk) =>
      codexSessionFiles(configDir, sinceMs, walk),
    reader: codexTelemetryReader,
  },
  readQuotaWindows: readCodexQuotaWindows,
};
