// Scope: the record of each candidate client check, bound to the exact artifact
// (tool, version, program digest), the machine's target and the revision of
// Jig's client contract, and the rule by which the updater adopts a candidate
// only through a passing record that applies to that artifact. A missing,
// unreadable, failing or differently bound record keeps the client in use.
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { DIGEST } from "../digest.ts";
import { ok, type Outcome, refuse } from "../refusal.ts";
import {
  closed,
  literal,
  oneOf,
  parseJson,
  type Read,
  text,
  whole,
} from "../shape.ts";
import { TOOL_IDS, type ToolId } from "../tools.ts";
import {
  CHECK_NAMES,
  CLIENT_VERSION_RE,
  checkResultsPath,
  clientsDir,
} from "./types.ts";

export const CLIENT_CHECK_RESULT_SCHEMA = "jig-client-check-result/v1";

/**
 * Revision of the contract a candidate client is checked against (the checks
 * in `check.ts` and what they require). Raise it when a check is added or
 * changed: a result recorded under an older revision then no longer applies.
 */
export const CLIENT_CONTRACT_REVISION = 1;

/** Bytes read from the log's end when deciding; older lines stay in the file for audit. */
const TAIL_BYTES = 1024 * 1024;

const shortText = text(/^[^\0]{1,512}$/u);

const checkResultRecord = closed(
  {
    schema: literal(CLIENT_CHECK_RESULT_SCHEMA),
    tool: oneOf(TOOL_IDS),
    version: text(CLIENT_VERSION_RE),
    programDigest: text(DIGEST),
    target: text(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    contractRevision: whole(1),
    source: shortText,
    checkedAtMs: whole(0),
    outcome: oneOf(["pass", "fail"]),
  },
  { failedCheck: oneOf(CHECK_NAMES), reason: shortText },
);
export type ClientCheckResult = Read<typeof checkResultRecord>;

/** A pass names no failure; a failure names the check that failed. */
const consistent = (r: ClientCheckResult): boolean =>
  r.outcome === "pass"
    ? r.failedCheck === undefined && r.reason === undefined
    : r.failedCheck !== undefined;

/** One log line as a result, or undefined when it is not a whole, consistent one. */
function readLine(line: string): ClientCheckResult | undefined {
  const parsed = parseJson(line, checkResultRecord, "client check result");
  return parsed.ok && consistent(parsed.value) ? parsed.value : undefined;
}

/** The last `TAIL_BYTES` of the log; a line cut by the window's start is dropped. */
function readTail(path: string): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    const tail = buffer.subarray(0, read).toString("utf8");
    return start === 0 ? tail : tail.slice(tail.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

/** Whether the log ends inside a line, as an interrupted write leaves it. */
function endsTorn(path: string): boolean {
  if (!existsSync(path)) return false;
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** The exact artifact and machine a result must name to apply. */
export interface CandidateArtifact {
  readonly tool: ToolId;
  readonly version: string;
  readonly programDigest: string;
  readonly target: string;
  readonly contractRevision: number;
}

/** Appends one result to `<home>/harness/clients/check-results.jsonl`; a write that fails is answered, since without it no candidate can be adopted. */
export function appendCheckResult(
  home: string,
  entry: Omit<ClientCheckResult, "schema">,
): Outcome<ClientCheckResult> {
  const record: ClientCheckResult = {
    schema: CLIENT_CHECK_RESULT_SCHEMA,
    ...entry,
  };
  const checked = parseJson(
    JSON.stringify(record),
    checkResultRecord,
    "client check result",
  );
  if (!checked.ok || !consistent(checked.value))
    return refuse("internal-defect", "malformed client check result");
  const path = checkResultsPath(home);
  const line = JSON.stringify(checked.value);
  try {
    mkdirSync(clientsDir(home), { recursive: true, mode: 0o700 });
    // A line an interrupted write left unfinished is closed first, so it
    // cannot swallow this one.
    appendFileSync(path, `${endsTorn(path) ? "\n" : ""}${line}\n`, {
      mode: 0o600,
    });
    const back = readTail(path).trimEnd().split("\n").at(-1);
    if (back !== line)
      return refuse(
        "dependency-unavailable",
        "client check result could not be read back",
      );
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `client check result could not be recorded (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return ok(record);
}

/** The results in the log's tail in the order they were recorded; a line that is not a whole, consistent result is skipped and can never count as a pass. */
export function readCheckResults(home: string): readonly ClientCheckResult[] {
  const path = checkResultsPath(home);
  if (!existsSync(path)) return [];
  try {
    const out: ClientCheckResult[] = [];
    for (const line of readTail(path).split("\n")) {
      const result = line.trim() === "" ? undefined : readLine(line);
      if (result !== undefined) out.push(result);
    }
    return out;
  } catch (error) {
    swallow(error, "an unreadable result log holds every candidate");
    return [];
  }
}

export type AdoptionDecision =
  | { readonly adopt: true; readonly result: ClientCheckResult }
  | { readonly adopt: false; readonly reason: string };

/**
 * Whether `artifact` may be adopted: the last recorded result naming its
 * tool, version, program digest, target and contract revision must be a pass.
 * Order is the order of recording, not the clock's. A missing result, one for
 * another digest, target or revision, and a failure all keep the client in use.
 */
export function adoptionDecision(
  results: readonly ClientCheckResult[],
  artifact: CandidateArtifact,
): AdoptionDecision {
  const named = results.filter(
    (r) => r.tool === artifact.tool && r.version === artifact.version,
  );
  const applicable = named.filter(
    (r) =>
      r.programDigest === artifact.programDigest &&
      r.target === artifact.target &&
      r.contractRevision === artifact.contractRevision,
  );
  const newest = applicable.at(-1);
  const label = `${artifact.tool} ${artifact.version}`;
  if (newest === undefined) {
    const other = named[named.length - 1];
    if (other === undefined)
      return { adopt: false, reason: `no check result for ${label}` };
    const differs =
      other.programDigest !== artifact.programDigest
        ? `digest ${other.programDigest}, not ${artifact.programDigest}`
        : other.target !== artifact.target
          ? `target ${other.target}, not ${artifact.target}`
          : `contract revision ${other.contractRevision}, not ${artifact.contractRevision}`;
    return {
      adopt: false,
      reason: `the check result for ${label} names ${differs}`,
    };
  }
  if (newest.outcome !== "pass") {
    return {
      adopt: false,
      reason: `${label} failed its ${newest.failedCheck ?? "contract"} check${newest.reason === undefined ? "" : `: ${newest.reason}`}`,
    };
  }
  return { adopt: true, result: newest };
}
