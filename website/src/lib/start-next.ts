/**
 * What the hub does with an issue, as the figure on With a hub lets a reader
 * try it: the conditions of packages/hub/README.md § Offers without the
 * command, and the outcome in the order the hub's reasons matter to a person.
 */
export interface Situation {
  /** The issue carries the label the team chose. */
  label: boolean;
  /** Another open issue blocks it. */
  blocked: boolean;
  /** A person put it on hold. */
  held: boolean;
  /** A machine has a free place. */
  room: boolean;
}

export const OUTCOMES = {
  leaves: {
    title: "The hub leaves it alone",
    text: "Without your team's label the hub starts nothing. You can still start an agent on the issue yourself.",
    tone: "wait",
  },
  held: {
    title: "It waits until the hold ends",
    text: "A person put the issue on hold. The hub starts it once a person ends the hold.",
    tone: "wait",
  },
  blocked: {
    title: "It waits for the other issue",
    text: "When the issue that blocks it is closed, the hub starts this one without anyone asking.",
    tone: "wait",
  },
  room: {
    title: "It waits for a free place",
    text: "The hub looks again within a minute. An agent starts once a machine has a free place.",
    tone: "wait",
  },
  starts: {
    title: "An agent starts",
    text: "A machine claims the issue, the hub permits the start, and an agent begins. The result is a draft pull request.",
    tone: "begins",
  },
} as const;
export type Outcome = keyof typeof OUTCOMES;

export function outcomeOf(s: Situation): Outcome {
  if (!s.label) return "leaves";
  if (s.held) return "held";
  if (s.blocked) return "blocked";
  return s.room ? "starts" : "room";
}
