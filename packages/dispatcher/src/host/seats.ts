// Scope: how many attempts this host runs at once, and on which runner. A slot
// is taken from the claim until nothing of the agent runs any more. What the
// agent proposed may then wait for its owner, so it counts only toward the
// host's limit.
import type { HostConfig, Runner } from "./config.ts";

/** The place of one attempt. */
export interface Seat {
  readonly runner: Runner;
  /** The agent has ended, so its slot is free. */
  readonly agentEnded: () => void;
  /** The attempt is over for this host. */
  readonly leave: () => void;
}

/** `freed` is told whenever another attempt may fit. */
export function openSeats(
  { runners, limit }: Pick<HostConfig, "runners" | "limit">,
  freed: () => void,
) {
  const running = new Map<Runner, number>();
  let held = 0;

  /** The first runner in the configured order that has a free slot. */
  const next = () =>
    held < limit
      ? runners.find((each) => (running.get(each) ?? 0) < each.slots)
      : undefined;

  return {
    hasRoom: () => next() !== undefined,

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

    take(): Seat | undefined {
      const runner = next();
      if (!runner) return undefined;
      const count = (change: number) =>
        running.set(runner, (running.get(runner) ?? 0) + change);
      count(1);
      held += 1;
      let state: "runs" | "waits" | "left" = "runs";
      const agentEnded = () => {
        if (state !== "runs") return;
        state = "waits";
        count(-1);
        freed();
      };
      return {
        runner,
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
