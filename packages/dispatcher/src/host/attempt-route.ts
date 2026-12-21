import type { LaunchTarget } from "@jig/protocol/contract";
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
