/**
 * The words of the figures on Models and learning. What each sentence rests
 * on is in EVIDENCE, held by models.test.ts: when one of these places
 * changes, the figure is checked again.
 */
import type { Evidence, Step } from "./architecture.ts";
import type { Sign, Tone } from "./scene.ts";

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
    text: "The machine starts nothing new on it until the limit resets. An agent that is already working goes on. If the provider stops it, that attempt is over and a person can grant another.",
  },
  {
    id: "other",
    title: "The next issue goes to account B",
    text: "The machine takes an account that has room and may do this level of work. If no account has room, the issue waits.",
  },
  {
    id: "rounds",
    title: "Repairs end after five rounds",
    text: "In each round an agent answers the review comments and works on the failed checks. Two rounds in a row without a new commit also end the repairs.",
  },
  {
    id: "person",
    title: "Then a person takes over",
    text: "The hub starts no more rounds on this pull request, and the dashboard says that it waits for a person.",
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
    title: "Below 30 results there is no figure",
    text: "A result is known once the pull request is merged or closed, or when the agent finished without making one. With fewer than 30, the report says “too few”.",
  },
  {
    id: "merged",
    name: "Merged",
    a: "a percentage",
    b: TOO_FEW,
    title: "How much of the work was merged",
    text: "This is the share of the known results that ended in a merge. An agent that finished and made no pull request lowers the share of its model.",
  },
  {
    id: "rounds",
    name: "Repair rounds",
    a: "a median",
    b: TOO_FEW,
    title: "How often a change was repaired",
    text: "This is the median, the middle value, over the pull requests that were merged or closed. Those that needed no repair count as zero.",
  },
  {
    id: "minutes",
    name: "Minutes",
    a: "a median",
    b: TOO_FEW,
    title: "How long the agent worked",
    text: "This is the median time from the start of the agent to its end. The time a person needs for the review is not in it.",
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

export interface Turn {
  id: string;
  name: string;
  sign: Sign;
  tone: Tone;
  title: string;
  text: string;
  facts: readonly { name: string; value: string }[];
}

/** How a mistake becomes a rule. */
export const TURNS: readonly Turn[] = [
  {
    id: "note",
    name: "Note",
    sign: "requirements",
    tone: "accent",
    title: "The mistake is written down",
    text: "At the end of its work an agent notes what went wrong, and which instruction, check or review should have prevented it. Your team turns these notes on first.",
    facts: [
      { name: "Who acts", value: "An agent, or a person who saw it" },
      { name: "Leaves", value: "A note that names the kind of mistake" },
    ],
  },
  {
    id: "count",
    name: "Count",
    sign: "score",
    tone: "accent",
    title: "The same mistake is counted",
    text: "The notes of all your repositories can go to one place. An agent groups them when a person asks for it, the most frequent kind first.",
    facts: [
      { name: "Who acts", value: "An agent, when a person asks" },
      { name: "Leaves", value: "A list, with how often each kind came back" },
    ],
  },
  {
    id: "propose",
    name: "Propose",
    sign: "plan",
    tone: "accent",
    title: "An agent proposes a change",
    text: "It names the file and writes the new text. For a mistake that came back, it prefers a check that runs by itself to one more instruction.",
    facts: [
      { name: "Who acts", value: "An agent" },
      { name: "Leaves", value: "A proposal, and nothing changed yet" },
    ],
  },
  {
    id: "try",
    name: "Try",
    sign: "publisher",
    tone: "accent",
    title: "A new check is tried on old code",
    text: "It has to find the mistake in the code as it was before the correction. It also has to stay quiet on code that is right.",
    facts: [
      { name: "Who acts", value: "An agent" },
      { name: "Leaves", value: "Test cases that stay with the check" },
    ],
  },
  {
    id: "decide",
    name: "Decide",
    sign: "merge",
    tone: "amber",
    title: "A person decides",
    text: "They approve each proposal, change it, put it off or turn it down. If nobody is there, the agent stops at the proposal.",
    facts: [
      { name: "Who acts", value: "A person of your team" },
      { name: "Leaves", value: "A decision with its reason" },
    ],
  },
  {
    id: "use",
    name: "Use",
    sign: "agent",
    tone: "accent",
    title: "The rule counts for every agent",
    text: "It reaches your repository as a pull request, and every later change is held to it. Whether mistakes come back less often is not known: Jig counts them, but has no trend to show yet.",
    facts: [
      { name: "Who acts", value: "Every agent, on every change" },
      { name: "Leaves", value: "Hits and false alarms to judge the rule by" },
    ],
  },
  {
    id: "withdraw",
    name: "Withdraw",
    sign: "drive",
    tone: "red",
    title: "A rule can be taken back",
    text: "When a check raises too many false alarms, or another one finds the same mistakes, its owner can remove it. They write down what is lost and when it should come back.",
    facts: [
      { name: "Who acts", value: "The person who owns the check" },
      { name: "Leaves", value: "The reason, and when to bring it back" },
    ],
  },
];

const HUB = "packages/hub/README.md";
const REVIEW = "plugin/skills/review-reflections/SKILL.md";
const SETTINGS = "plugin/CONFIGURATION.md";
/** The places the page's sentences were read from, by section. */
export const EVIDENCE: Readonly<Record<string, readonly Evidence[]>> = {
  choosing: [
    {
      says: "Without a repository's own section the rules are only shown",
      file: SETTINGS,
      holds: "do-item derives and prints each route and applies none",
    },
    {
      says: "In a session the agent keeps its model",
      file: "plugin/skills/do-item/README.md",
      holds:
        "the route is reported and the implementer runs on the model it ran on before",
    },
    {
      says: "The smallest models build nothing",
      file: SETTINGS,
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
      says: "A limit met at work ends the attempt",
      file: HUB,
      holds: "An agent that meets the limit at work has spent its attempt",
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
      holds: "| `drive.max_total_rounds` | whole number from 1 to 50 | `8` |",
    },
    {
      says: "No limit in hours unless set",
      file: SETTINGS,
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
  ],
  learning: [
    {
      says: "Nothing changes without a person",
      file: REVIEW,
      holds: "**Change nothing without approval.**",
    },
    {
      says: "Alone, the agent stops at the proposals",
      file: REVIEW,
      holds: "In an unattended session, stop here and report the proposals.",
    },
    {
      says: "A check rather than an instruction",
      file: REVIEW,
      holds: "over another instruction when the class recurred",
    },
    {
      says: "The old code has to show the mistake",
      file: "modules/M8-learning-loop/README.md",
      holds: "pinning the commit *before* the fix",
    },
    {
      says: "A removed check keeps its reason",
      file: "modules/M1-gates-enforcement-ladder/check-review.md",
      holds: "the coverage lost and the condition for restoring it",
    },
  ],
};
