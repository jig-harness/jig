/**
 * `drive-state.ts park-budget [PR] --round R`: the size-budget recheck's park
 * (`growth.ts`'s `sizeBudgetStatus`). Records the framed scope decision on
 * stdin under the `scope` class, keyed by the round (`budget-decision.ts`),
 * through the same validation and admission as any `park`. `--round` must name
 * the state's current round, the one drive-status just counted.
 */
import { isDigits } from "../../../../../../../plugin/shared/cli.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import { SIZE_BUDGET_CLASS, sizeBudgetKey } from "./budget-decision.ts";
import { framedPark } from "./framed-park.ts";
import type { StateStore } from "./store.ts";

export async function parkBudget(
  store: StateStore,
  a: { restoreRound: string; paths: string[] },
): Promise<number> {
  if (!isDigits(a.restoreRound))
    fail(2, "park-budget requires --round R, the round drive-status counted");
  const round = Number.parseInt(a.restoreRound, 10);
  const current = store.read().state.rounds;
  if (round < 1 || round !== current)
    fail(
      2,
      `park-budget: --round ${round} is not the current round (${current}); the recheck parks only the round it judged`,
    );
  return framedPark(
    store,
    {
      key: sizeBudgetKey(round),
      kind: "finding",
      parkClass: SIZE_BUDGET_CLASS,
      reason: "",
      paths: a.paths,
    },
    (s) => {
      if (s.rounds !== round)
        fail(
          2,
          `park-budget: the round moved to ${s.rounds} before round ${round}'s park was recorded`,
        );
      return s;
    },
  );
}
