// Scope: how many attempts this host runs at once, and on which runner. A slot
// is taken from the claim until nothing of the agent runs any more. A place of
// the host's limit is kept until the Hub has the result too. What then waits for
// its owner or for a hold needs no agent, so it keeps no other attempt out.
import type { HostConfig, Runner, RunnerStage } from "./config.ts";
import { dispatchProvider } from "./dispatch-provider.ts";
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
  /** The Hub has the result of the ended agent, so the limit's place is free. */
  readonly proposed: () => void;
  /** The attempt is over for this host. */
  readonly leave: () => void;
}

type Choice =
  | {
      readonly runner: Runner;
      readonly turnRunner: Runner;
      readonly eligible: readonly Runner[];
      readonly weeklyChoice: boolean;
      readonly reason: string;
    }
  | {
      readonly runner: undefined;
      readonly turnRunner: undefined;
      readonly eligible: readonly Runner[];
      readonly weeklyChoice: false;
      readonly reason: string;
    };

function choiceDecision(
  runner: Runner | undefined,
  name: string | undefined,
  weeklyChoice: boolean,
  weighted: boolean,
): string {
  if (name !== undefined) return "by issue label";
  if (weeklyChoice) return "because its weekly limit resets first";
  if (weighted) return `by weighted turn (weight ${runner?.weight ?? 1})`;
  return "by list order";
}

/** `freed` is told whenever another attempt may fit. */
export function openSeats(
  config: Pick<HostConfig, "runners" | "limit"> &
    Partial<Pick<HostConfig, "repositories">>,
  isUsable: (runner: Runner) => boolean,
  freed: () => void,
  turnsFile?: string,
  /** Whether the runner's reserve cannot be read. It is taken last. */
  isUnread: (runner: Runner) => boolean = () => false,
  /** How many agents the host's memory holds, when the operator sized one. */
  memory?: MemoryRoom,
  /** When the runner's weekly limit resets, when its usage says. */
  weeklyReset: (runner: Runner) => number | undefined = () => undefined,
) {
  const { limit } = config;
  const repos = Object.keys(config.repositories ?? {});
  const running = new Map<string, number>();
  /** The attempts that are not over, those whose result waits too. */
  let held = 0;
  /** Those of them that take a place of the host's limit. */
  let placed = 0;
  /** A place for one attempt, taken even when the limit is met already. */
  function takePlace() {
    held += 1;
    placed += 1;
    let isPlaced = true;
    let isHeld = true;
    const giveBack = () => {
      if (isPlaced) placed -= 1;
      isPlaced = false;
    };
    return {
      proposed() {
        if (!isPlaced) return;
        giveBack();
        freed();
      },
      leave() {
        if (!isHeld) return;
        isHeld = false;
        held -= 1;
        giveBack();
        freed();
      },
    };
  }
  const agents = () => [...running.values()].reduce((sum, n) => sum + n, 0);
  const hasMemory = () => memory?.admits(agents()) ?? true;
  const atRunner = (runner: Runner) => running.get(runner.name) ?? 0;
  const count = (runner: Runner, change: number) =>
    running.set(runner.name, atRunner(runner) + change);
  const stages = new Map<string, number>();
  let turns: ReturnType<typeof runnerTurn> | undefined;
  function turnFor(runners: readonly Runner[]) {
    if (!runners.some(({ weight }) => weight !== undefined)) return undefined;
    turns ??= runnerTurn(turnsFile);
    return turns;
  }

  const keyOf = (runner: Runner, stage: RunnerStage) =>
    `${runner.name}:${stage}`;
  const atStage = (runner: Runner, stage: RunnerStage) =>
    stages.get(keyOf(runner, stage)) ?? 0;
  const servesStage = (runner: Runner, stage: RunnerStage) =>
    repos.length > 0
      ? repos.some((repo) => !outsideRoute(runner, { repo, stage }))
      : !outsideRoute(runner, { stage });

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
    if (atRunner(runner) >= runner.slots)
      return `${runner.name} has no free slot`;
    return isUsable(runner)
      ? undefined
      : `${runner.name} is temporarily unavailable`;
  }

  const free = () =>
    config.runners.filter(
      (runner) => runner.weight !== 0 && !unavailable(runner),
    );
  const enabled = () => config.runners.filter(({ weight }) => weight !== 0);
  const open = () => (placed < limit && hasMemory() ? free() : []);

  /** Those whose reserve can be read, or all when it can be for none. */
  function readFirst(able: readonly Runner[], passed: string[]) {
    const read = able.filter((runner) => !isUnread(runner));
    if (read.length === 0) return able;
    for (const { name } of able.filter((runner) => !read.includes(runner)))
      passed.push(`${name}'s reserve cannot be read`);
    return read;
  }

  /** Within the chosen runner's provider, keep only runners whose weekly limit
   * resets first. When any peer has a known reset, peers with an unknown reset
   * are excluded alongside later ones; when none has a known reset, the chosen
   * runner stands unchanged. Unread usage has already been passed over when any
   * runner's reserve can be read. */
  function preferWeeklyReset(
    picked: Runner,
    readable: readonly Runner[],
    turn: ReturnType<typeof runnerTurn> | undefined,
  ) {
    const provider = dispatchProvider(picked);
    const peers = readable.filter(
      (runner) => dispatchProvider(runner) === provider,
    );
    if (peers.length < 2) return { runner: picked, weeklyChoice: false };
    const resets = new Map(
      peers.map((runner) => [runner, weeklyReset(runner)] as const),
    );
    const known = [...resets.values()].filter(
      (reset): reset is number => reset !== undefined,
    );
    if (known.length === 0) return { runner: picked, weeklyChoice: false };
    const earliest = Math.min(...known);
    const winners = peers.filter((runner) => resets.get(runner) === earliest);
    const weeklyChoice = winners.length < peers.length;
    if (winners.includes(picked)) return { runner: picked, weeklyChoice };
    const runner = (turn ? turn.choose(winners) : winners[0]) ?? picked;
    return { runner, weeklyChoice };
  }

  function choose(
    runners: readonly Runner[],
    route: Route,
    name?: string,
  ): Choice {
    const turn = turnFor(runners);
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
    const turnRunner =
      name === undefined && turn ? turn.choose(eligible) : eligible[0];
    if (!turnRunner)
      return {
        runner: undefined,
        turnRunner: undefined,
        eligible,
        weeklyChoice: false,
        reason: choiceReason(
          undefined,
          route,
          choiceDecision(undefined, name, false, Boolean(turn)),
          passed,
        ),
      };
    const { runner, weeklyChoice } =
      name === undefined
        ? preferWeeklyReset(turnRunner, eligible, turn)
        : { runner: turnRunner, weeklyChoice: false };
    const decision = choiceDecision(runner, name, weeklyChoice, Boolean(turn));
    return {
      runner,
      turnRunner,
      eligible,
      weeklyChoice,
      reason: choiceReason(runner, route, decision, passed),
    };
  }

  /** Usable slots for each stage under the runners' stages, stage caps,
   * account limits, the host's limit and memory room. Running attempts of a
   * stage are counted in its room, so the Hub takes them off; attempts of
   * other stages take theirs from the runners they run on and the host. */
  function allStageSlots(): Readonly<Record<RunnerStage, number>> {
    const { runners } = config;
    const able = enabled().filter(isUsable);
    const byMemory = memory?.agents();
    const cap = Math.min(limit, byMemory ?? Infinity);
    return Object.fromEntries(
      RUNNER_STAGES.map((stage) => {
        const freeSlots = able
          .filter((runner) => servesStage(runner, stage))
          .reduce((sum, runner) => {
            const slotsFree = runner.slots - atRunner(runner);
            const capFree =
              (runner.stageCaps?.[stage] ?? runner.slots) -
              atStage(runner, stage);
            return sum + Math.max(0, Math.min(slotsFree, capFree));
          }, 0);
        // The Hub deducts live attempts even if a reload removed their stage.
        const ofStage = runners.reduce(
          (sum, runner) => sum + atStage(runner, stage),
          0,
        );
        const hostRoom = Math.max(0, cap - (agents() - ofStage));
        return [stage, Math.min(hostRoom, ofStage + freeSlots)];
      }),
    ) as Record<RunnerStage, number>;
  }

  return {
    /** Total slots under the local account limits, including slots in use. An
     * agent on a runner that cannot take another one still counts: the Hub
     * takes every running agent off. */
    capacity() {
      const listed = enabled();
      const localSlots = Math.min(
        limit,
        listed.reduce((sum, { slots }) => sum + slots, 0),
      );
      const able = listed.filter(isUsable);
      const usable = able.reduce((sum, { slots }) => sum + slots, 0);
      const inUse = config.runners
        .filter((runner) => !able.includes(runner))
        .reduce((sum, runner) => sum + atRunner(runner), 0);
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
      totalSlots: config.runners.reduce((sum, { slots }) => sum + slots, 0),
      availableSlots:
        placed < limit
          ? Math.min(
              free().reduce(
                (sum, each) => sum + each.slots - atRunner(each),
                0,
              ),
              Math.max(0, (memory?.agents() ?? Infinity) - agents()),
            )
          : 0,
      activeAttempts: held,
    }),

    /** A place toward the limit alone, for what an earlier process left. */
    hold: takePlace,

    explain: (name: string | undefined, route: Route) => {
      const choice = choose(config.runners, route, name);
      return config.runners.some(routingEnabled) ||
        route.tier ||
        route.allowedProviders ||
        choice.weeklyChoice
        ? choice.reason
        : undefined;
    },

    take(name?: string, route: Route = { stage: "pickup" }): Seat | undefined {
      if (placed >= limit) return undefined;
      memory?.sample(agents());
      if (!hasMemory()) return undefined;
      const { runners } = config;
      const routing = route.tier !== undefined || runners.some(routingEnabled);
      const turn = turnFor(runners);
      const initial = choose(runners, route, name);
      if (!initial.runner) return undefined;
      const share = memory?.hold();
      let selected = initial;
      let at = initial.runner;
      let started = false;
      const occupy = (change: 1 | -1) => {
        count(at, change);
        const key = keyOf(at, route.stage);
        stages.set(key, atStage(at, route.stage) + change);
        if (!started) turn?.reserve(selected.turnRunner, change);
      };
      occupy(1);
      const place = takePlace();
      let state: "runs" | "waits" = "runs";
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
        reason: () =>
          routing || selected.weeklyChoice ? selected.reason : undefined,
        started() {
          if (started || state !== "runs") return;
          share?.launched();
          turn?.started(selected.turnRunner, selected.eligible);
          turn?.reserve(selected.turnRunner, -1);
          started = true;
        },
        move() {
          if (state !== "runs" || started) return false;
          occupy(-1);
          const next = choose(runners, route, name);
          if (next.runner) {
            selected = next;
            at = next.runner;
          }
          occupy(1);
          return next.runner !== undefined;
        },
        agentEnded,
        proposed() {
          if (state === "waits") place.proposed();
        },
        leave() {
          agentEnded();
          place.leave();
        },
      };
    },
  };
}

export type Seats = ReturnType<typeof openSeats>;
