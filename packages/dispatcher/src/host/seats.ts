// Scope: how many attempts this host runs at once, and on which runner. A slot
// is taken from the claim until nothing of the agent runs any more. What the
// agent proposed may then wait for its owner, so it counts only toward the
// host's limit.
import type { HostConfig, Runner } from "./config.ts";

/** The place of one attempt. */
export interface Seat {
  readonly runner: () => Runner;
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
) {
  const running = new Map<Runner, number>();
  let held = 0;
  const count = (runner: Runner, change: number) =>
    running.set(runner, (running.get(runner) ?? 0) + change);

  /** The runners that can start an agent now, in the configured order. An
   * issue may name one, and then no other is taken. */
  const free = (name?: string) =>
    runners.filter(
      (each) =>
        (name === undefined || each.name === name) &&
        (running.get(each) ?? 0) < each.slots &&
        isUsable(each),
    );
  const open = (name?: string) => (held < limit ? free(name) : []);

  return {
    /** The names of the runners a new attempt could take now. */
    open: (): string =>
      open()
        .map(({ name }) => name)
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

    take(name?: string): Seat | undefined {
      const [first] = open(name);
      if (!first) return undefined;
      let at = first;
      count(at, 1);
      held += 1;
      let state: "runs" | "waits" | "left" = "runs";
      const agentEnded = () => {
        if (state !== "runs") return;
        state = "waits";
        count(at, -1);
        freed();
      };
      return {
        runner: () => at,
        move() {
          count(at, -1);
          const [next] = free(name);
          if (next) at = next;
          count(at, 1);
          return next !== undefined;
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
