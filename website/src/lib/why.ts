/**
 * The figure on Why Jig (components/factory/Pile.astro): changes that wait
 * for a person, with and without Jig's rules, checks and review before that
 * person. It shows a relation. The numbers below are assumptions that make
 * it visible; none of them was measured, and the page says so.
 */
import type { Step } from "./architecture.ts";

const ASSUMED = {
  /** Changes each agent finishes in the time the figure shows. */
  changesPerAgent: 3,
  /** How often a person can read a change in that time. */
  readings: 12,
  /** How often a person reads one change until it is right. */
  readingsPerChange: { direct: 3, jig: 1 },
} as const;

/** The road a change takes: straight to a person, or past Jig's steps. */
export type Road = keyof typeof ASSUMED.readingsPerChange;

/** The changes that still wait for a person at the end. */
export function waiting(road: Road, agents: number): number {
  const { changesPerAgent, readings, readingsPerChange } = ASSUMED;
  const written = agents * changesPerAgent;
  return Math.max(0, written - readings / readingsPerChange[road]);
}

/** How many agents work at the same time, and what that does to the piles. */
export const CROWDS: readonly (Step & { mark: string; agents: number })[] = [
  {
    id: "one-agent",
    agents: 1,
    mark: "1",
    title: "With one agent, a person keeps up",
    text: "Some changes go back for repair and are read again. With one agent there is time for that, and nothing is left waiting.",
  },
  {
    id: "four-agents",
    agents: 4,
    mark: "4",
    title: "With four agents, unchecked changes pile up",
    text: "A person has to find the mistakes in a change that comes straight from an agent, so changes wait. Where Jig's checks and review come first, agents repair what these find, and nothing waits.",
  },
  {
    id: "eight-agents",
    agents: 8,
    mark: "8",
    title: "With eight agents, changes wait on both roads",
    text: "The pile behind Jig's checks and review is smaller. It grows too when a person reads each change before the merge, so start only as many agents as your team can answer.",
  },
];
