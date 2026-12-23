// Scope: the record of each candidate client check, bound to the exact artifact
// (tool, version, program digest), the machine's target and the revision of
// Jig's client contract, and the rule by which the updater adopts a candidate
// only through a passing record that applies to that artifact. A missing,
// unreadable, failing or differently bound record keeps the client in use.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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

/** Results read back when deciding; older lines stay in the file for audit. */
const READ_LIMIT = 2000;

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
  if (!checked.ok) return refuse("internal-defect", `malformed ${checked.at}`);
  try {
    mkdirSync(clientsDir(home), { recursive: true, mode: 0o700 });
    appendFileSync(checkResultsPath(home), `${JSON.stringify(record)}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `client check result could not be recorded (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return ok(record);
}

/** The newest readable results, oldest first; a line that does not parse is skipped and can never count as a pass. */
export function readCheckResults(
  home: string,
  limit = READ_LIMIT,
): readonly ClientCheckResult[] {
  const path = checkResultsPath(home);
  if (!existsSync(path)) return [];
  try {
    const out: ClientCheckResult[] = [];
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    for (const line of lines.slice(-limit)) {
      const parsed = parseJson(line, checkResultRecord, "client check result");
      if (parsed.ok) out.push(parsed.value);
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
 * Whether `artifact` may be adopted: the newest result naming its tool,
 * version, program digest, target and contract revision must be a pass. A
 * missing result, one for another digest, target or revision, and a failure
 * all keep the client in use.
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
  const newest = applicable.reduce<ClientCheckResult | undefined>(
    (best, r) =>
      best === undefined || r.checkedAtMs >= best.checkedAtMs ? r : best,
    undefined,
  );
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
