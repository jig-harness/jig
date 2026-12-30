/**
 * The words of the figures on Models and learning. What each sentence rests
 * on is in EVIDENCE, held by models.test.ts: when one of these places
 * changes, the figure is checked again.
 */
import type { Evidence, Step } from "./architecture.ts";
import type { Sign } from "./scene.ts";
import { RELEASED } from "./security.ts";

/** An account that runs out, and a change that keeps coming back. */
export const ACCOUNT_STEPS: readonly Step[] = [
  {
    id: "places",
    title: "Each account has its places",
    text: "Whoever runs the machine says how many agents each account may run at once. They can also keep a part of the account's limit free for people.",
  },
  {
    id: "limit",
    title: "Account A reaches its limit",
    text: "The machine starts nothing new on it at least until the limit resets, or for an hour if it does not know the time. An agent that is already working goes on. If the provider stops it, that attempt is over, and the hub offers the issue again.",
  },
  {
    id: "other",
    title: "The next issue goes to account B",
    text: "The machine takes an account that has room and may do this level of work. Your team can say which accounts may pay, and which only stand in for them. If none can take it, an issue with your team's label waits.",
  },
  {
    id: "rounds",
    title: "Repairs end after five rounds",
    text: "In each round an agent answers the review comments and works on the failed checks. Two rounds in a row without a new commit also end the repairs.",
  },
  {
    id: "person",
    title: "Then a person takes over",
    text: "The hub starts no more rounds for comments and checks, and the dashboard says that it waits for a person. Merge conflicts have five rounds of their own.",
  },
];

/** The rows of the report that compares models. `a` and `b` are what stands
    in the columns of a model with enough results and one with too few. */
export interface Measure {
  id: string;
  name: string;
  a?: string;
  b?: string;
  title: string;
  text: string;
}
const TOO_FEW = "too few";
export const MEASURES: readonly Measure[] = [
  {
    id: "results",
    name: "Known results",
    title: "Below 30 values there is no figure",
    text: "A result is known once the pull request is merged or closed, or an issue finished or failed without one. A repair cut short stays unknown. Below 30, the report says “too few” and leaves out the share. Rounds and minutes count on their own.",
  },
  {
    id: "merged",
    name: "Merged",
    a: "a percentage",
    b: TOO_FEW,
    title: "How much of the work was merged",
    text: "This is the share of the known results that ended in a merge. An issue that finished or failed without a pull request lowers the share of its model.",
  },
  {
    id: "rounds",
    name: "Repair rounds",
    a: "a median",
    b: TOO_FEW,
    title: "How often a change was repaired",
    text: "This is the median, the middle value, over the hub's pull requests that were merged or closed. Those that needed no repair count as zero. It needs 30 pull requests of its own.",
  },
  {
    id: "minutes",
    name: "Minutes",
    a: "a median",
    b: TOO_FEW,
    title: "How long the agent worked",
    text: "This is the median time from the start of the agent to its end. It needs 30 measured times of its own. The time a person needs for the review is not in it.",
  },
  {
    id: "cost",
    name: "Cost",
    a: "not in the report",
    b: "not in the report",
    title: "Nobody knows yet what a model saves",
    text: "On 23 December 2026 Jig counted 993 of its own agent runs, from three days, that had reported their tokens. None had a confirmed price. No saving has been measured.",
  },
];

/** A station on the way from a mistake to a rule. */
type Turn = readonly [
  sign: Sign,
  title: string,
  text: string,
  who: string,
  leaves: string,
];

/** How a mistake becomes a rule, by the name of each station. */
export const TURNS = {
  Note: [
    "requirements",
    "The mistake is written down",
    "After more than three review rounds, or when you ask, an agent notes what went wrong, and which instruction, check or review should have prevented it. Your team turns these notes on first.",
    "An agent, or a person who saw it",
    "A note that names the kind of mistake",
  ],
  Count: [
    "score",
    "The same mistake is counted",
    "The notes of all your repositories can go to one place. An agent groups them when a person asks for it, the most frequent kind first.",
    "An agent, when a person asks",
    "A list, with how often each kind came back",
  ],
  Propose: [
    "plan",
    "An agent proposes a change",
    "It names the file and writes the new text. For a mistake that came back, it prefers a check that runs by itself to one more instruction.",
    "An agent",
    "A proposal, and nothing changed yet",
  ],
  Try: [
    "publisher",
    "A new check is tried on old code",
    "It should find the mistake in the code as it was before the correction, and stay quiet on code that is right.",
    "An agent",
    "Test cases that stay with the check",
  ],
  Decide: [
    "merge",
    "A person decides",
    "They approve each proposal, change it, put it off or turn it down. If nobody is there, the agent stops at the proposal.",
    "A person of your team",
    "A decision with its reason",
  ],
  Use: [
    "agent",
    "The rule counts for every agent",
    "It reaches your repository as a pull request. If it is a check that blocks, every later change has to pass it. Whether mistakes come back less often is not known: Jig counts them, but has no trend to show yet.",
    "Every agent, on every change",
    "A rule your team can judge by its hits and false alarms",
  ],
  Withdraw: [
    "drive",
    "A rule can be taken back",
    "When another check finds the same mistakes, its owner can remove it and writes down what is lost and when it should come back. A check with too many false alarms can stay as advice if another one still blocks.",
    "The person who owns the check",
    "The reason, and when to bring it back",
  ],
} as const satisfies Readonly<Record<string, Turn>>;

const HUB = "packages/hub/README.md";
const REVIEW = "plugin/skills/review-reflections/SKILL.md";
const SETTINGS = "plugin/CONFIGURATION.md";
/** The places the page's sentences were read from, by section. */
export const EVIDENCE: Readonly<Record<string, readonly Evidence[]>> = {
  choosing: [
    {
      says: "Without a repository's own section the rules are only shown",
      file: SETTINGS,
      at: RELEASED,
      holds: "do-item derives and prints each route and applies none",
    },
    {
      says: "In a session the agent keeps its model",
      file: "plugin/skills/do-item/README.md",
      at: RELEASED,
      holds:
        "the route is reported and the implementer runs on the model it ran on before",
    },
    {
      says: "The smallest models build nothing",
      file: SETTINGS,
      at: RELEASED,
      holds: "any tier mapped to a Scout model (`haiku`, `luna`)",
    },
    {
      says: "A machine's account lists its levels",
      file: HUB,
      holds: "Complexity tiers this runner serves.",
    },
  ],
  accounts: [
    {
      says: "A part of the limit stays free",
      file: HUB,
      holds: "stops new launches at 60% used, until that window resets",
    },
    {
      says: "An account at its limit is skipped",
      file: HUB,
      holds:
        "one whose account has reached its limit, until the time the limit ends",
    },
    {
      says: "The wait can be longer than the provider's limit",
      file: HUB,
      holds: "even when the provider's own limit ends sooner",
    },
    {
      says: "After a limit met at work the issue gets its try back and is offered again",
      file: "tools/packages/hub-linear-claim-refusal.test.ts",
      holds:
        "a budget refusal still gives the state and assignee back and returns the runner budget",
    },
    {
      says: "Every account of a machine may pay unless a list says otherwise",
      file: HUB,
      holds: "Without `payer`, any account a machine lists may run work",
    },
    {
      says: "Some accounts can be listed to stand in only",
      file: HUB,
      holds:
        "A stand-in pays only when every own account is at its limit, is paused, may not do the work, or is on no machine that is up.",
    },
    {
      says: "Five rounds, or two without a new commit",
      file: HUB,
      holds:
        "After five rounds for comments and checks, or after two in a row that left the head as it was, the Hub offers no more",
    },
    {
      says: "A daily amount can be passed",
      file: HUB,
      holds:
        "Runs under way always finish, so the last ones can pass the daily amount",
    },
    {
      says: "An account paid by use needs a daily amount",
      file: HUB,
      holds:
        "It needs `account`, and starts nothing until the Hub has a [spend cap]",
    },
    {
      says: "Eight rounds in a session",
      file: SETTINGS,
      at: RELEASED,
      holds: "| `drive.max_total_rounds` | whole number from 1 to 50 | `8` |",
    },
    {
      says: "No limit in hours unless set",
      file: SETTINGS,
      at: RELEASED,
      holds:
        "| `drive.max_wall_clock_hours` | number of hours, at least `0.1` | No cap |",
    },
  ],
  comparing: [
    { says: "28 days", file: HUB, holds: "launches in the past 28 days" },
    {
      says: "Fewer than 30 values give no figure",
      file: HUB,
      holds: "a share or median of fewer than 30 values is `null`",
    },
    {
      says: "The figures themselves",
      file: "packages/hub/src/storage/measurement/model-performance.ts",
      holds: "const MIN_SAMPLE = 30;",
    },
    {
      says: "An issue that failed without a pull request counts as not merged",
      file: "packages/hub/src/storage/measurement/model-performance.ts",
      holds: 'row.terminal === "failed") && !Number(row.pending_pull)',
    },
  ],
  learning: [
    {
      says: "Nothing changes without a person",
      file: REVIEW,
      at: RELEASED,
      holds: "**Change nothing without approval.**",
    },
    {
      says: "Alone, the agent stops at the proposals",
      file: REVIEW,
      at: RELEASED,
      holds: "In an unattended session, stop here and report the proposals.",
    },
    {
      says: "A check rather than an instruction",
      file: REVIEW,
      at: RELEASED,
      holds: "over another instruction when the class recurred",
    },
    {
      says: "The old code has to show the mistake",
      file: "modules/M8-learning-loop/README.md",
      at: RELEASED,
      holds: "pinning the commit *before* the fix",
    },
    {
      says: "A removed check keeps its reason",
      file: "modules/M1-gates-enforcement-ladder/check-review.md",
      at: RELEASED,
      holds: "the coverage lost and the condition for restoring it",
    },
  ],
};
