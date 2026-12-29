import { factsOf } from "./actions/drive-hold.ts";
import {
  rearmableBySteward,
  stewardRecords,
  type RefusedRearm,
} from "./steward.ts";
import { sameFacts } from "./recovery-facts.ts";
import type { RepoObservation } from "./tick-observe.ts";
import type { DrivenPr } from "./types.ts";

export const REARM_DUPLICATE = "the rearm was already proposed on these facts";

export function rearmFacts(pr: DrivenPr | undefined, held: boolean): string {
  return JSON.stringify(
    pr ? [factsOf(pr), rearmableBySteward(pr, held)] : null,
  );
}

export function refusedRearms(
  observation: RepoObservation,
  root?: string,
): RefusedRearm[] {
  const { drives, held, opened } = observation;
  const byTarget = new Map<string, RefusedRearm>();
  for (const kept of stewardRecords(opened.repo.slug, root)) {
    if (kept.value.kind !== "rearm" || kept.refusal === null) continue;
    const { target, facts } = kept.value;
    const pr = drives.find((drive) => `PR #${drive.number}` === target);
    if (kept.refusal.facts !== rearmFacts(pr, pr ? held.has(pr.number) : false))
      continue;
    const key = JSON.stringify([target, facts]);
    const equivalent = [...byTarget.entries()].find(
      ([, prior]) => prior.target === target && sameFacts(prior.facts, facts),
    );
    if (kept.refusal.reason === REARM_DUPLICATE && equivalent) continue;
    if (equivalent) byTarget.delete(equivalent[0]);
    byTarget.set(key, {
      record: kept.id,
      kind: "rearm",
      target,
      facts,
      refusal: kept.refusal.reason,
    });
  }
  return [...byTarget.values()];
}
