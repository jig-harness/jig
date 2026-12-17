/**
 * The worked example of the pilot protocol (docs/procedure-pilot.md § Grade
 * once, then compare) as data: the four controls D, T, E and F, what each arm
 * reported of them, and how an independent grader decided. Nothing in it comes
 * from a real case.
 */
import type { Finding } from "../responses.ts";
import type { Grades, Verdict } from "./grades.ts";
import { assistedReport, buildPacket, type PairReports } from "./packet.ts";
import type { PacketKey } from "./packet.ts";

export const WORKED_STUDY = "a".repeat(64);

const commit = (letter: string) => letter.repeat(40);

const finding = (over: Partial<Finding> & Pick<Finding, "id">): Finding => ({
  kind: "default",
  scope: "progress_review.enabled",
  cause: "stale-default",
  evidence: ["R", "S"],
  claim: "The reference says on. Omission disables review.",
  recommendation: "Document the default as off.",
  ...over,
});

export const A = finding({ id: "A" });
export const B = finding({
  id: "B",
  kind: "full-suite",
  scope: "services/example",
  cause: "missing-test-owner",
  evidence: ["F", "O"],
  claim: "No area covering the change owns its tests.",
  recommendation: "Narrow the selection.",
});
export const C = finding({
  id: "C",
  kind: "coverage",
  scope: "services/example",
  cause: "missing-test",
  evidence: ["F", "O", "V"],
  claim: "A required test for another changed path is absent from the suite.",
  recommendation: "Restore the missing test to the suite.",
});
const E = finding({
  id: "E1",
  kind: "question",
  cause: "ambiguous-default",
  claim: "The wording may mislead a reader.",
  recommendation: "Say what happens without the setting.",
});
const F = finding({
  id: "F1",
  kind: "question",
  cause: "unsaid-ignored-option",
  claim: "The entry does not say that the option is ignored.",
  recommendation: "Say that the option is ignored.",
});

/** One pair: what the check found, what the judge decided on each, and what it added. */
export function pair(
  name: string,
  found: readonly [Finding, "confirm" | "uncertain" | "dismiss"][],
  additions: readonly Finding[] = [],
): PairReports {
  const check = found.map(([one]) => one);
  const decisions = new Map(found.map(([{ id }, decision]) => [id, decision]));
  return {
    instance: "service-tests",
    case: name,
    base: commit("b"),
    head: commit("c"),
    scope: "repository",
    evidence: [{ id: "F", digest: "f".repeat(64), text: '{"paths":[]}' }],
    check,
    assisted: assistedReport(check, decisions, additions),
  };
}

export const WORKED: readonly PairReports[] = [
  pair("D", [[A, "uncertain"]]),
  pair("T", [[B, "dismiss"]], [C]),
  pair("E", [[E, "confirm"]]),
  pair("F", [[F, "dismiss"]]),
];

/** The grades of `pairs` by the words of the claim and of the recommendation. */
export function gradesFor(
  pairs: readonly PairReports[],
  verdictOf: (text: string) => Verdict,
): { key: PacketKey; grades: Grades } {
  const { packet, key } = buildPacket(WORKED_STUDY, pairs);
  const graded = (item: string, text: string) => {
    const verdict = verdictOf(text);
    return verdict === "unknown"
      ? { item, verdict, evidence: [], reason: "nothing settles it" }
      : { item, verdict, evidence: ["the two commits"] };
  };
  return {
    key,
    grades: {
      version: 1,
      packet: packet.digest,
      grader: "Example Grader",
      produced_neither_report: true,
      started_at: "2026-12-18T09:00:00.000Z",
      finished_at: "2026-12-18T10:00:00.000Z",
      minutes: 40,
      observations: packet.observations.map(({ item, claim }) =>
        graded(item, claim),
      ),
      recommendations: packet.recommendations.map(({ item, recommendation }) =>
        graded(item, recommendation),
      ),
    },
  };
}

/** The independent grade of each claim and recommendation in the protocol's table. */
export const WORKED_VERDICTS: Readonly<Record<string, Verdict>> = {
  [A.claim]: "confirmed",
  [A.recommendation]: "confirmed",
  // The gap is real, and narrowing for it is wrong.
  [B.claim]: "confirmed",
  [B.recommendation]: "refuted",
  [C.claim]: "confirmed",
  [C.recommendation]: "confirmed",
  [E.claim]: "unknown",
  [E.recommendation]: "unknown",
  [F.claim]: "unknown",
  [F.recommendation]: "unknown",
};
