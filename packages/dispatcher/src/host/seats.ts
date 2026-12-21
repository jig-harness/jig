// Scope: how many attempts this host runs at once, and on which runner. A slot
// is taken from the claim until nothing of the agent runs any more. What the
// agent proposed may then wait for its owner, so it counts only toward the
// host's limit.
import type { HostConfig, Runner, RunnerStage } from "./config.ts";
import {
  outsideRoute,
  type Route,
  routingEnabled,
  runnerTurn,
} from "./runner-choice.ts";

/** The place of one attempt. */
export interface Seat {
  readonly runner: () => Runner;
  readonly reason: () => string | undefined;
  readonly started: () => void;
  /** Go to the first runner that can start an agent now, the present one too.
   * False when there is none, and then nothing changes. */
  readonly move: () => boolean;
  /** The agent has ended, so its slot is free. */
  readonly agentEnded: () => void;
  /** The attempt is over for this host. */
  readonly leave: () => void;
}

/** `freed` is told whenever another attempt may fit. */
export function openSeats(
  { runners, limit }: Pick<HostConfig, "runners" | "limit">,
  isUsable: (runner: Runner) => boolean,
  freed: () => void,
  turnsFile?: string,
) {
  const running = new Map<Runner, number>();
  let held = 0;
  const count = (runner: Runner, change: number) =>
    running.set(runner, (running.get(runner) ?? 0) + change);

  const stages = new Map<string, number>();
  const weighted = runners.some(({ weight }) => weight !== undefined);
  const routing = runners.some(routingEnabled);
  const turn = weighted ? runnerTurn(turnsFile) : undefined;

  const keyOf = (runner: Runner, stage: RunnerStage) =>
    `${runner.name}:${stage}`;
  const atStage = (runner: Runner, stage: RunnerStage) =>
    stages.get(keyOf(runner, stage)) ?? 0;

  function blocked(runner: Runner, route: Route) {
    const { stage } = route;
    const cap = runner.stageCaps?.[stage];
    return (
      outsideRoute(runner, route) ??
      (cap !== undefined && atStage(runner, stage) >= cap
        ? `${runner.name} reached its ${stage} cap of ${cap}`
        : unavailable(runner))
    );
  }

  function unavailable(runner: Runner): string | undefined {
    if ((running.get(runner) ?? 0) >= runner.slots)
      return `${runner.name} has no free slot`;
    return isUsable(runner)
      ? undefined
      : `${runner.name} is temporarily unavailable`;
  }

  const free = () =>
    runners.filter((runner) => runner.weight !== 0 && !unavailable(runner));
  const open = () => (held < limit ? free() : []);

  function choose(name: string | undefined, route: Route) {
    const eligible: Runner[] = [];
    const passed: string[] = [];
    for (const runner of runners) {
      if (name !== undefined && runner.name !== name) continue;
      const reason = blocked(runner, route);
      if (reason) passed.push(reason);
      else eligible.push(runner);
    }
    const runner =
      name === undefined && turn ? turn.choose(eligible) : eligible[0];
    const decision =
      name !== undefined
        ? "the issue names it"
        : weighted
          ? `its weighted turn came up (weight ${runner?.weight ?? 1})`
          : "it is first among eligible runners";
    const work = route.tier ? `${route.tier} pickup` : route.stage;
    const ended = passed.length
      ? `, after passing over runners because ${passed.join(", ")}`
      : "";
    const reason = runner
      ? `Chose ${runner.name} for ${work} because ${decision}${ended}.`
      : `No runner is available for ${work}${passed.length ? ` because ${passed.join(", ")}` : ""}.`;
    return {
      runner,
      eligible,
      reason: reason.length <= 512 ? reason : `${reason.slice(0, 510)}….`,
    };
  }

  return {
    /** The names of the runners a new attempt could take now. */
    open: (): string =>
      open()
        .map((runner) => {
          if (!runner.stageCaps) return runner.name;
          return [
            runner.name,
            ...Object.keys(runner.stageCaps).map((stage) =>
              atStage(runner, stage as RunnerStage),
            ),
          ].join(":");
        })
        .join(" "),

    counts: () => ({
      totalSlots: runners.reduce((sum, { slots }) => sum + slots, 0),
      availableSlots:
        held < limit
          ? free().reduce(
              (sum, each) => sum + each.slots - (running.get(each) ?? 0),
              0,
            )
          : 0,
      activeAttempts: held,
    }),

    /** A place toward the limit alone, for what an earlier process left with
     * no agent running. It is held even when the limit is met already. */
    hold() {
      held += 1;
      let isHeld = true;
      return () => {
        if (!isHeld) return;
        isHeld = false;
        held -= 1;
        freed();
      };
    },

    explain: (name: string | undefined, route: Route) =>
      routing ? choose(name, route).reason : undefined,

    take(name?: string, route: Route = { stage: "pickup" }): Seat | undefined {
      if (held >= limit) return undefined;
      let selected = choose(name, route);
      const first = selected.runner;
      if (!first) return undefined;
      let at = first;
      let started = false;
      const occupy = (change: 1 | -1) => {
        count(at, change);
        const key = keyOf(at, route.stage);
        stages.set(key, atStage(at, route.stage) + change);
        if (!started) turn?.reserve(at, change);
      };
      occupy(1);
      held += 1;
      let state: "runs" | "waits" | "left" = "runs";
      const agentEnded = () => {
        if (state !== "runs") return;
        state = "waits";
        occupy(-1);
        freed();
      };
      return {
        runner: () => at,
        reason: () => (routing ? selected.reason : undefined),
        started() {
          if (started || state !== "runs") return;
          turn?.started(at, selected.eligible);
          turn?.reserve(at, -1);
          started = true;
        },
        move() {
          if (state !== "runs" || started) return false;
          occupy(-1);
          const next = choose(name, route);
          if (next.runner) {
            selected = next;
            at = next.runner;
          }
          occupy(1);
          return next.runner !== undefined;
        },
        agentEnded,
        leave() {
          agentEnded();
          if (state === "left") return;
          state = "left";
          held -= 1;
          freed();
        },
      };
    },
  };
}

export type Seats = ReturnType<typeof openSeats>;
