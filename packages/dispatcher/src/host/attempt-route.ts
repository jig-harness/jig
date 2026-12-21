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
): Pick<LaunchTarget, "model" | "route" | "runnerChoice"> {
  const { name, kind, model, effort, supplier } = seat.runner();
  const { tier } = seat.route;
  const runnerChoice = seat.reason();
  const custom = signIn.ANTHROPIC_BASE_URL || signIn.OPENCODE_BASE_URL;
  return {
    model,
    ...(runnerChoice ? { runnerChoice } : {}),
    route: {
      runner: name,
      ...(effort === undefined ? {} : { effort }),
      ...(tier === undefined ? {} : { tier }),
      supplier: supplier ?? (custom ? "custom" : DEFAULT_SUPPLIERS[kind]),
    },
  };
}

/** The attempts whose Hub refused the route. */
const withoutRoute = new WeakSet<object>();

/** The ledger for one attempt's launch. A Hub from before the route was
 * recorded refuses the whole request, so it is asked again without the route.
 * The next attempt asks with it, because the Hub may be newer by then. */
export function routedLaunch(
  ledger: LaunchLedger,
  attempt: object,
): Pick<LaunchLedger, "perform"> {
  return {
    async perform(lease, effect, ...steps) {
      if (!withoutRoute.has(attempt)) {
        const outcome = await ledger.perform(lease, effect, ...steps);
        if (
          outcome.state !== "not-started" ||
          outcome.code !== "invalid-request"
        )
          return outcome;
        withoutRoute.add(attempt);
      }
      const { route: _route, ...target } = effect.target;
      return await ledger.perform(lease, { ...effect, target }, ...steps);
    },
  };
}
