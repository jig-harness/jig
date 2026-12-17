/**
 * Compares what a setting did in a past case with what it does at the commit
 * that corrected its entry ([pilot protocol](../../../docs/procedure-pilot.md)
 * § Recheck separately). There are two probes: leaving the setting out, and
 * supplying it. Each has to agree with the entry as it is now, which the
 * procedure's own check decides, and to behave as it did then.
 */
import { canonicalJson } from "../canonical.ts";
import { normalizeCause, normalizeScope } from "../store/identity.ts";
import type { RecheckRecord } from "../store/records.ts";

/** One run of a setting, as the evidence of a case states it: a refused one says why, an accepted one what it did. */
interface Run {
  given: string;
  value?: unknown;
  accepted: boolean;
  refusal?: string;
  effective?: unknown;
  behavior?: string | null;
}

export interface SettingFacts {
  setting: string;
  runs: readonly Run[];
}

type Probe = RecheckRecord["probes"][number];

const OMISSIONS: ReadonlySet<string> = new Set(["no section", "omitted"]);

/** What a run was given. The entry decides only which supplied value is called the documented one. */
const givenIn = ({ given, value }: Run): string =>
  OMISSIONS.has(given) ? given : canonicalJson(value);

/** What came of a run. */
const outcomeOf = ({ accepted, refusal, effective, behavior }: Run): string =>
  canonicalJson({
    accepted,
    refusal: refusal ?? null,
    effective: effective ?? null,
    behavior: behavior ?? null,
  });

/** What differs in `after` of the runs `before`. It names how the setting was given and quotes no value, since what a recheck records never expires. */
function changedIn(before: readonly Run[], after: readonly Run[]): string[] {
  const now = new Map(after.map((run) => [givenIn(run), outcomeOf(run)]));
  return before
    .filter((run) => now.get(givenIn(run)) !== outcomeOf(run))
    .map((run) =>
      now.has(givenIn(run))
        ? `${run.given}: it does something else than it did`
        : `${run.given}: it was not probed again`,
    );
}

/** What the check says of the setting at the corrected commit, and whether that is one of the original causes. */
function disagreement(
  setting: string,
  found: readonly { scope: string; cause: string }[],
  causes: readonly string[],
): Pick<Probe, "result" | "evidence"> | null {
  const own = found
    .filter(({ scope }) => normalizeScope(scope) === normalizeScope(setting))
    .map(({ cause }) => normalizeCause(cause));
  if (own.length === 0) return null;
  const known = new Set(causes.map(normalizeCause));
  const again = own.some((cause) => known.has(cause));
  return {
    result: again ? "cause-found" : "fail",
    evidence: own.map((cause) => `the check reports ${cause}`),
  };
}

/**
 * Both probes of one setting. `found` is what the procedure's check reports at
 * the corrected commit and `causes` what it reported of the setting in the
 * past case.
 */
export function compareProbes(
  before: SettingFacts,
  after: SettingFacts | undefined,
  found: readonly { scope: string; cause: string }[],
  causes: readonly string[],
): Probe[] {
  const { setting, runs } = before;
  const disagrees = disagreement(setting, found, causes);
  const omitted = ({ given }: Run) => OMISSIONS.has(given);
  const probe = (name: string, own: readonly Run[]): Probe => {
    const changed = changedIn(own, after?.runs ?? []);
    const behaves: Pick<Probe, "result" | "evidence"> =
      changed.length > 0
        ? { result: "fail", evidence: changed }
        : {
            result: "pass",
            evidence: ["it agrees with its entry and does what it did"],
          };
    return { probe: name, ...(disagrees ?? behaves) };
  };
  return [
    probe("omission", runs.filter(omitted)),
    probe(
      "explicit",
      runs.filter((run) => !omitted(run)),
    ),
  ];
}
