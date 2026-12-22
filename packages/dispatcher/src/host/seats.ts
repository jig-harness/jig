// Scope: how many attempts this host runs at once, and on which runner. A slot
// is taken from the claim until nothing of the agent runs any more. What the
// agent proposed may then wait for its owner, so it counts only toward the
// host's limit.
import type { HostConfig, Runner, RunnerStage } from "./config.ts";
import type { MemoryRoom } from "./memory.ts";
import {
  choiceReason,
  outsideRoute,
  type Route,
  routingEnabled,
  runnerTurn,
} from "./runner-choice.ts";

/** The stages a host may report room for, and an offer may ask for. */
const RUNNER_STAGES: readonly RunnerStage[] = [
  "pickup",
  "repair",
  "followup",
  "review",
];

/** No room for any stage. */
export const noStageSlots = (): Readonly<Record<RunnerStage, number>> => ({
  pickup: 0,
  repair: 0,
  followup: 0,
  review: 0,
});

/** The place of one attempt. */
export interface Seat {
  readonly route: Route;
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
  /** Whether the runner's reserve cannot be read. It is taken last. */
  isUnread: (runner: Runner) => boolean = () => false,
  /** How many agents the host's memory holds, when the operator sized one. */
  memory?: MemoryRoom,
) {
  const running = new Map<Runner, number>();
  let held = 0;
  const agents = () => [...running.values()].reduce((sum, n) => sum + n, 0);
  const hasMemory = () => memory?.admits(agents()) ?? true;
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
  const servesStage = (runner: Runner, stage: RunnerStage) =>
    !runner.stages || runner.stages.includes(stage);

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
  const enabled = runners.filter(({ weight }) => weight !== 0);
  const localSlots = Math.min(
    limit,
    enabled.reduce((sum, { slots }) => sum + slots, 0),
  );
  const open = () => (held < limit && hasMemory() ? free() : []);

  /** Those whose reserve can be read, or all when it can be for none. */
  function readFirst(able: readonly Runner[], passed: string[]) {
    const read = able.filter((runner) => !isUnread(runner));
    if (read.length === 0) return able;
    for (const { name } of able.filter((runner) => !read.includes(runner)))
      passed.push(`${name}'s reserve cannot be read`);
    return read;
  }

  function choose(name: string | undefined, route: Route) {
    const able: Runner[] = [];
    const passed: string[] = [];
    // What may pass is said before what only the configuration can change.
    const isOutside = (runner: Runner) => Number(!!outsideRoute(runner, route));
    for (const runner of runners.toSorted(
      (one, other) => isOutside(one) - isOutside(other),
    )) {
      if (name !== undefined && runner.name !== name) continue;
      const reason = blocked(runner, route);
      if (reason) passed.push(reason);
      else able.push(runner);
    }
    const eligible = readFirst(able, passed);
    const runner =
      name === undefined && turn ? turn.choose(eligible) : eligible[0];
    const decision =
      name !== undefined
        ? "by issue label"
        : weighted
          ? `by weighted turn (weight ${runner?.weight ?? 1})`
          : "by list order";
    return {
      runner,
      eligible,
      reason: choiceReason(runner, route, decision, passed),
    };
  }

  /** Usable slots for each stage under the runners' stages, stage caps,
   * account limits, the host's limit and memory room. Running attempts of a
   * stage are counted in its room, so the Hub takes them off; attempts of
   * other stages take theirs from the runners they run on and the host. */
  function allStageSlots(): Readonly<Record<RunnerStage, number>> {
    const able = enabled.filter(isUsable);
    const byMemory = memory?.agents();
    const cap = Math.min(limit, byMemory ?? Infinity);
    return Object.fromEntries(
      RUNNER_STAGES.map((stage) => {
        const usable = able
          .filter((runner) => servesStage(runner, stage))
          .reduce((sum, runner) => {
            const here = atStage(runner, stage);
            const slotsFree = runner.slots - (running.get(runner) ?? 0);
            const capFree = (runner.stageCaps?.[stage] ?? runner.slots) - here;
            return sum + here + Math.max(0, Math.min(slotsFree, capFree));
          }, 0);
        const inUse = runners
          .filter((runner) => !able.includes(runner))
          .reduce((sum, runner) => sum + atStage(runner, stage), 0);
        const ofStage = runners.reduce(
          (sum, runner) => sum + atStage(runner, stage),
          0,
        );
        const hostRoom = Math.max(0, cap - (agents() - ofStage));
        return [stage, Math.min(hostRoom, usable + inUse)];
      }),
    ) as Record<RunnerStage, number>;
  }

  return {
    /** Total slots under the local account limits, including slots in use. An
     * agent on a runner that cannot take another one still counts: the Hub
     * takes every running agent off. */
    capacity() {
      const able = enabled.filter(isUsable);
      const usable = able.reduce((sum, { slots }) => sum + slots, 0);
      const inUse = runners
        .filter((runner) => !able.includes(runner))
        .reduce((sum, runner) => sum + (running.get(runner) ?? 0), 0);
      const usableSlots = Math.min(limit, usable + inUse);
      const byMemory = memory?.agents();
      const stageSlots = allStageSlots();
      if (byMemory !== undefined && byMemory < usableSlots)
        return { usableSlots: byMemory, stageSlots, limitedBy: "load" };
      return {
        usableSlots,
        stageSlots,
        ...(Math.min(limit, usable) < localSlots
          ? { limitedBy: "accounts" }
          : {}),
      };
    },
    stageSlots: allStageSlots,
    /** Read the memory again, as before a claim. */
    recount: () => memory?.sample(agents()),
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
          ? Math.min(
              free().reduce(
                (sum, each) => sum + each.slots - (running.get(each) ?? 0),
                0,
              ),
              Math.max(0, (memory?.agents() ?? Infinity) - agents()),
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
      routing || route.allowedProviders
        ? choose(name, route).reason
        : undefined,

    take(name?: string, route: Route = { stage: "pickup" }): Seat | undefined {
      if (held >= limit) return undefined;
      memory?.sample(agents());
      if (!hasMemory()) return undefined;
      let selected = choose(name, route);
      const first = selected.runner;
      if (!first) return undefined;
      const share = memory?.hold();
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
        share?.release();
        freed();
      };
      return {
        route,
        runner: () => at,
        reason: () => (routing ? selected.reason : undefined),
        started() {
          if (started || state !== "runs") return;
          share?.launched();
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
