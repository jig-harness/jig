import type { LaunchTarget } from "@jig/protocol/contract";
import type { LaunchLedger } from "./attempt.ts";
import type { Seat } from "./seats.ts";

const DEFAULT_SUPPLIERS = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "google",
  opencode: "custom",
};

/** Record the launch selection without retaining the endpoint or sign-in. */
export function launchSelection(
  seat: Seat,
  signIn: Readonly<Record<string, string>>,
  briefProfile?: string,
): Pick<LaunchTarget, "model" | "route" | "runnerChoice"> {
  const { name, kind, model, effort, supplier, account } = seat.runner();
  const { tier } = seat.route;
  const runnerChoice = seat.reason();
  const custom = signIn.ANTHROPIC_BASE_URL || signIn.OPENCODE_BASE_URL;
  return {
    model,
    ...(runnerChoice ? { runnerChoice } : {}),
    route: {
      runner: name,
      ...(account === undefined ? {} : { account: account.name }),
      ...(effort === undefined ? {} : { effort }),
      ...(tier === undefined ? {} : { tier }),
      supplier: supplier ?? (custom ? "custom" : DEFAULT_SUPPLIERS[kind]),
      ...(briefProfile === undefined ? {} : { briefProfile }),
    },
  };
}

/** The attempts whose Hub refused the route. */
const withoutRoute = new WeakSet<object>();
const withoutAccount = new WeakSet<object>();

/** Retry with the fields an older Hub understands. The next attempt tries
 * the complete route again in case the Hub has been upgraded. */
export function routedLaunch(
  ledger: LaunchLedger,
  attempt: object,
): Pick<LaunchLedger, "perform"> {
  return {
    async perform(lease, effect, ...steps) {
      const { route, ...target } = effect.target;
      if (route && !withoutRoute.has(attempt)) {
        const { account, ...earlierRoute } = route;
        if (account !== undefined && !withoutAccount.has(attempt)) {
          const outcome = await ledger.perform(lease, effect, ...steps);
          if (
            outcome.state !== "not-started" ||
            outcome.code !== "invalid-request"
          )
            return outcome;
          withoutAccount.add(attempt);
        }
        const outcome = await ledger.perform(
          lease,
          { ...effect, target: { ...target, route: earlierRoute } },
          ...steps,
        );
        if (
          outcome.state !== "not-started" ||
          outcome.code !== "invalid-request"
        )
          return outcome;
        withoutRoute.add(attempt);
      }
      return await ledger.perform(lease, { ...effect, target }, ...steps);
    },
  };
}
