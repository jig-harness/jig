/**
 * The words of the Safeguards page and what proves them. What the plugin does
 * is read at its release, what a hub does on main. A limit the reader has to
 * act on stands inside the sentence it limits (docs/VOICE.md). The evidence is
 * listed for the reader at /docs/evidence/; architecture.test.ts fails when
 * one of its files no longer says so. Last checked on 2026-12-29.
 */
import type { Evidence } from "./architecture.ts";
import type { Sign, Tone } from "./scene.ts";
import { released } from "./security.ts";

/** Who catches a mistake, and what a reader can expect of each. */
export type Kind = "rule" | "agent" | "program" | "person";
export const KINDS: Readonly<
  Record<Kind, { word: string; sign: Sign; tone: Tone }>
> = {
  rule: { word: "A written rule asks", sign: "requirements", tone: "blue" },
  agent: { word: "An agent judges", sign: "read", tone: "blue" },
  program: { word: "A program refuses", sign: "publisher", tone: "accent" },
  person: { word: "A person decides", sign: "merge", tone: "amber" },
};

/** The way a change goes, as the columns of the figure. */
export const PLACES = [
  "While it writes",
  "Before the pull request",
  "On the pull request",
  "With a person",
] as const;

/** A mistake, and what meets it at each place. */
export interface Mistake {
  id: string;
  name: string;
  /** What stands at each of PLACES, if anything. */
  meets: readonly (Kind | undefined)[];
  title: string;
  text: string;
  /** Words of the text that lead to the same subject on the Security page. */
  link?: { words: string; href: string };
}

const NONE = undefined;
export const MISTAKES: readonly Mistake[] = [
  {
    id: "breaks",
    name: "Breaks what worked before",
    meets: [NONE, NONE, "program", NONE],
    title: "Your tests hold the change back",
    text: "Jig does not call the pull request ready to merge while a required check fails, is missing or still runs. A skipped check counts as passed, as on GitHub. Checks find only what your tests cover.",
  },
  {
    id: "drops",
    name: "Drops lines in a merge conflict",
    meets: [NONE, NONE, "program", NONE],
    title: "A program looks for the lost lines",
    text: "After resolving a conflict, the agent runs a program that compares the result with both sides. It fails when a line that either side added is gone and the agent has recorded no reason. It skips blank lines and lines of punctuation alone.",
  },
  {
    id: "unfinished",
    name: "Calls unfinished work done",
    meets: [NONE, NONE, "program", NONE],
    title: "Jig reads the state on GitHub",
    text: "A pull request is ready to merge when the required checks passed, every review comment has its answer and nothing conflicts. If your team has a reviewing agent, it must have read the newest version.",
  },
  {
    id: "endless",
    name: "Repeats the same repair",
    meets: [NONE, NONE, "program", "person"],
    title: "Jig counts the rounds",
    text: "The agent stops after eight reviewed versions with open comments, or three rounds in a row that change nothing. Then it asks a person. Your team can set other limits.",
  },
  {
    id: "merges",
    name: "Merges while nobody watches",
    meets: [NONE, NONE, "program", "person"],
    title: "Jig refuses the merge command",
    text: "In unattended review rounds it refuses the merges and direct pushes it sees. The agent uses your sign-ins, so protect the main branch on GitHub too. A person merges, unless your team delegates that.",
    link: { words: "your sign-ins", href: "/security/#credentials" },
  },
  {
    id: "ignores",
    name: "Ignores a rule of your team",
    meets: ["rule", "agent", NONE, "person"],
    title: "A reviewer compares it with your rules",
    text: "The agent reads your rules before it starts. Then a reviewing agent compares the change with the rules on your main branch, which the change cannot rewrite. Very small changes skip this review.",
  },
  {
    id: "misses",
    name: "Misses what the issue asked",
    meets: [NONE, "agent", NONE, "person"],
    title: "The reviewer gets the issue as well",
    text: "Before the pull request opens, a reviewing agent reads the change beside the issue and its acceptance criteria. Very small changes skip this review. Tests rarely notice this mistake, so look for it when you merge.",
  },
];

/** Which kind of safeguard does what, for a reader who wants to know what
    comes out the same every time. */
export const KIND_WORDS: readonly {
  kind: Exclude<Kind, "rule">;
  title: string;
  text: string;
  does: readonly string[];
}[] = [
  {
    kind: "program",
    title: "A program answers the same every time",
    text: "It compares facts, such as a commit or a number of rounds. Whatever must never happen belongs here.",
    does: [
      "Jig closes a review comment only after it has an answer.",
      "In unattended review rounds, how much an agent may decide alone is read from the main branch. A change cannot raise it.",
      "If Jig tags your releases, it waits until the checks of that very commit have passed.",
    ],
  },
  {
    kind: "agent",
    title: "An agent weighs what no program can",
    text: "It can miss something, and two readings can differ. Its findings on the pull request therefore end with an answer that people can read later.",
    does: [
      "It reviews the change for errors, security and your architecture decisions.",
      "In Claude Code, a second agent rules on a disputed comment. It can read files and change none.",
      "After the merge it looks for what is left to do, such as a finding that was postponed.",
    ],
  },
  {
    kind: "person",
    title: "A person answers for the change",
    text: "The agent stops and asks when a decision belongs to a person. Unless your team chooses otherwise, that includes:",
    does: [
      "Merging and releasing",
      "A wider scope than the issue had",
      "Anything destructive or legal",
      "A change to the rules that agents follow",
    ],
  },
];

/** What a hub changes about the same risk. */
export const WAYS: readonly {
  risk: string;
  session: string;
  hub: string;
  /** The same subject on the Security page. */
  link?: { label: string; href: string };
}[] = [
  {
    risk: "An agent merges its own work",
    session:
      "In unattended review rounds, the merge commands that Jig sees are refused. The agent uses your sign-in to GitHub.",
    hub: "It has no sign-in to GitHub. A person asks for the merge, and GitHub refuses if the branch has moved. Your team can let one request cover later repairs.",
    link: {
      label: "Which sign-ins an agent has",
      href: "/security/#credentials",
    },
  },
  {
    risk: "A change rewrites your workflows",
    session:
      "Jig treats it as any other change, so require an owner's approval for these files on GitHub.",
    hub: "It waits for a person before anything is pushed, unless your team switches that off.",
    link: {
      label: "What a harmful change can do",
      href: "/security/#hand-over",
    },
  },
  {
    risk: "Agents work on the same thing",
    session: "One session at a time repairs a pull request.",
    hub: "One machine at a time holds an issue. A result that comes too late is not published.",
  },
  {
    risk: "The state on GitHub is unclear",
    session:
      "A required check that is missing or still running does not count as passed. A skipped one does, as on GitHub.",
    hub: "What the hub could not read from GitHub keeps the pull request waiting.",
  },
  {
    risk: "Repairs go on and on",
    session:
      "Jig stops after eight reviewed versions with open comments, or three rounds in a row that change nothing.",
    hub: "A person takes over after five rounds of a kind, or two in a row that change nothing.",
  },
];

/** What one of Jig's practice modules asks of a repository. */
interface Practice {
  title: string;
  modules: readonly { id: string; asks: string }[];
}
/** The practice modules by what they protect, each with one thing it asks,
    in the columns of a wide page. */
export const PRACTICES: readonly (readonly Practice[])[] = [
  [
    {
      title: "Agents know what your team decided",
      modules: [
        {
          id: "M0",
          asks: "The instructions fit into what the agent's tool loads.",
        },
        {
          id: "M4",
          asks: "Documents carry an owner and a date, and a check reads them.",
        },
        {
          id: "M5",
          asks: "A decision that a program can test becomes a check.",
        },
      ],
    },
    {
      title: "Your team learns what was missed",
      modules: [
        {
          id: "M8",
          asks: "A missed mistake is recorded, and the reviewer gets a new point to look for.",
        },
        {
          id: "M11",
          asks: "A scheduled check that stopped running is reported.",
        },
      ],
    },
  ],
  [
    {
      title: "A check passes for the right reason",
      modules: [
        {
          id: "M1",
          asks: "A check that could not read its input does not pass.",
        },
        { id: "M14", asks: "A test job that ran no test fails." },
        {
          id: "M2",
          asks: "A generated file that differs from its source fails.",
        },
        {
          id: "M3",
          asks: "The files a change touches decide which checks it needs.",
        },
        {
          id: "M13",
          asks: "A job skipped to save time never turns a failure into a pass.",
        },
        {
          id: "M15",
          asks: "A database migration that was merged is never edited.",
        },
      ],
    },
  ],
  [
    {
      title: "Someone other than the author looks",
      modules: [
        {
          id: "M6",
          asks: "Requirements and designs are challenged before anyone builds.",
        },
        {
          id: "M7",
          asks: "A reviewer takes its instructions from outside the change.",
        },
        { id: "M9", asks: "A label keeps an issue for a person." },
      ],
    },
    {
      title: "What reaches users was verified",
      modules: [
        {
          id: "M10",
          asks: "What was merged is verified again before it is deployed.",
        },
        {
          id: "M16",
          asks: "A version is tagged on the commit whose checks passed.",
        },
      ],
    },
    {
      title: "Agents stay out of each other's way",
      modules: [
        {
          id: "M12",
          asks: "Agents on one machine have ports and test data of their own.",
        },
      ],
    },
  ],
];

const HUB_GUIDE = "packages/hub/README.md";
const criteria = (name: string) => `plugin/skills/audit/criteria/${name}.yaml`;

export const SAFEGUARD_EVIDENCE = {
  mistakes: [
    ...released("plugin/skills/drive-pr/README.md", {
      "A required check must complete on the newest version":
        "The exact check names that must complete on the converged head before the drive certifies it",
      "With no required check, Jig waits until some check has run":
        "When the base requires none, the drive also waits until some non-reviewer CI has registered on the head",
      "The rounds of one pull request are counted over every run":
        "It counts the distinct reviewed heads of the pull request across every launch, re-arm and takeover.",
      "Unattended rounds never merge":
        "It never approves, never merges, and never bypasses a hook.",
    }),
    ...released("plugin/skills/resolve-conflicts/SKILL.md", {
      "A program looks for each line that either side added":
        "For every text path it takes the lines each side added relative to the merge base, across the whole file, and looks for each in the staged result",
    }),
    ...released("plugin/skills/drive-pr/scripts/announce-merge-ready.ts", {
      "A skipped check does not hold a pull request back":
        "accepts a completed `neutral` or `skipped` check run as not-failing",
    }),
    ...released("plugin/skills/drive-pr/scripts/lib/driver/round-budget.ts", {
      "After two rounds that change nothing comes one more, then the work stops":
        "Running ONE more round with these diagnostics in the pass notice before stopping.",
    }),
    ...released("plugin/skills/drive-pr/scripts/lib/status/evaluate.ts", {
      "Ready needs the reviewing agent's review of this commit":
        "completed a review of THIS exact SHA and had nothing left to say",
    }),
    ...released("plugin/shared/drive-pass-graphql.ts", {
      "The merge command is refused in unattended rounds":
        "refusing direct forge merge; a person merges the pull request",
    }),
    ...released("plugin/MECHANISMS.md", {
      "The agent works with the person's own account":
        "a pass still runs as the same operating-system user",
    }),
    ...released("plugin/skills/review/SKILL.md", {
      "A change cannot rewrite the rules of its own review":
        "The change under review cannot define the rules it is reviewed against",
    }),
    ...released("plugin/skills/do-item/references/review-and-arm.md", {
      "The review comes before the pull request, after the checks":
        "Mandatory unless the diff is tiny.",
      "The reviewer gets the issue and its acceptance criteria":
        "Give the reviewer the full diff, the issue description and acceptance criteria",
      "The reviewer gets the rules from the main branch":
        "documented coding rules from the trusted base snapshot",
      "Very small changes skip it":
        "fewer than 20 non-test lines changed (Tiers 1–3 only)",
    }),
  ] as readonly Evidence[],
  kinds: [
    ...released(
      "plugin/skills/resolve-review-comments/scripts/lib/resolution-reply.ts",
      {
        "A review comment without an answer is not closed": "REPLY_REQUIRED",
      },
    ),
    ...released("plugin/skills/drive-pr/scripts/lib/state/lease.ts", {
      "One session acts on a pull request":
        "one session per worktree and one worktree per PR",
    }),
    ...released("plugin/shared/autonomy.ts", {
      "Unattended rounds never read from the change how much they may decide":
        "never from the pull request's own checkout",
      "Which decisions stop for a person when a team sets nothing":
        "The decision classes a drive may park on when a repository sets no",
    }),
    ...released("plugin/skills/changelog/scripts/tag.ts", {
      "A version is tagged on the checks of its own commit":
        "check on that commit itself has passed;",
    }),
    ...released("plugin/agents/review-arbiter.md", {
      "The agent that rules on a disputed comment can only read":
        "tools: Read, Grep, Glob",
    }),
    ...released("plugin/README.md", {
      "That agent exists in Claude Code only":
        "The `review-arbiter` agent is Claude Code only",
    }),
    ...released("plugin/skills/do-item/references/review-and-arm.md", {
      "What the reviewing agent reads the change for":
        "It covers correctness and edge cases, security (authorization, data isolation, injection), compliance with the repository's architecture decisions",
    }),
    ...released("plugin/skills/followup/SKILL.md", {
      "After the merge an agent looks for what is left to do":
        "A merge can leave its tracker item open, a deferred review finding unfiled",
    }),
    ...released("plugin/skills/review-reflections/SKILL.md", {
      "A person approves a change to the rules agents follow":
        "Change nothing without approval.",
    }),
  ] as readonly Evidence[],
  ways: [
    {
      says: "The hub's agent never sees the credential that writes",
      file: HUB_GUIDE,
      holds:
        "the publisher, does the rest with a credential the agent never sees",
    },
    {
      says: "A merge names the commit, so GitHub refuses a moved branch",
      file: "packages/dispatcher/src/publisher/merge-github.ts",
      holds: "sha: target.headSha,",
    },
    {
      says: "Merge when ready also covers later repairs, for seven days",
      file: HUB_GUIDE,
      holds: "seven days and follows repair pushes the Hub can prove",
    },
    {
      says: "A change to a protected file waits for a person before it is pushed",
      file: HUB_GUIDE,
      holds:
        "publisher waits for the owner of the host only when the change touches a protected path",
    },
    {
      says: "A team can switch that wait off",
      file: HUB_GUIDE,
      holds: "settings disables the approval wait for those changes.",
    },
    {
      says: "What nobody read keeps a pull request from ready",
      file: "tools/packages/hub-merge-blockers.test.ts",
      holds: "a summary that nobody read or that cannot be read is never ready",
    },
    {
      says: "One offer of work has one winner",
      file: "tools/packages/hub-lease.test.ts",
      holds:
        "one offer has one winner, and a lost reply gets the first answer again",
    },
    {
      says: "A result that comes too late is not published",
      file: "tools/design/hub-storage-result.test.ts",
      holds:
        "a proposal of a stopped or expired attempt is kept but cannot be published",
    },
    {
      says: "Five rounds of a kind reach a person",
      file: HUB_GUIDE,
      holds: "A person takes over after five rounds of a kind",
    },
    {
      says: "So do two in a row that change nothing",
      file: HUB_GUIDE,
      holds:
        "After five rounds for comments and checks, or after two in a row that left the",
    },
  ] as readonly Evidence[],
  practices: [
    ...released(criteria("M0-instruction-architecture"), {
      "The instructions are measured against the smallest limit":
        "CI measures the always-loaded context against the smallest budget of every runtime and reviewer that reads it",
    }),
    ...released(criteria("M1-gates-enforcement-ladder"), {
      "A check that could not read its input does not pass":
        "reports a missing or unreadable input",
    }),
    ...released(criteria("M2-generated-artifact-freshness"), {
      "A generated file that differs from its source fails":
        "a CI drift check that fails when the file is stale",
    }),
    ...released(criteria("M3-change-area-catalog"), {
      "The files a change touches decide which jobs run":
        "CI job selection is driven by the resolver",
    }),
    ...released(criteria("M4-docs-governance"), {
      "A check reads the owner and the date of each document":
        "A check validates every doc's frontmatter against the schema",
    }),
    ...released(criteria("M5-adr-practice"), {
      "A decision that can be tested becomes a check":
        "a checker enforces them on changed code in CI",
    }),
    ...released(criteria("M6-feature-delivery-pipeline"), {
      "Each stage is challenged before the next one uses it":
        "red-team critique clears before the next stage consumes the artifact",
    }),
    ...released(criteria("M7-pr-lifecycle-review"), {
      "A reviewer takes nothing from the change it reviews":
        "never the PR head it reviews",
    }),
    ...released(criteria("M8-learning-loop"), {
      "A missed mistake is recorded, and the reviewer gets a new point":
        "classify, file with a durable id, pre-fix fixture, additive lens, validate, measure",
    }),
    ...released(criteria("M9-tasks-memory"), {
      "A label keeps an issue for a person":
        "revokes autonomous execution/merge for the issue and its PR",
    }),
    ...released(criteria("M10-environments-deploy"), {
      "Only what passed after the merge is deployed":
        "is advanced only by the post-merge verification stage passing",
    }),
    ...released(criteria("M11-process-observability"), {
      "A schedule that stopped is reported":
        "so a schedule that stopped running never reads as green",
    }),
    ...released(criteria("M12-parallel-agent-ergonomics"), {
      "Each checkout has its own port":
        "the same worktree identity always maps to the same in-range port",
    }),
    ...released(criteria("M12-parallel-agent-ergonomics"), {
      "Each checkout has its own test data":
        "each worktree's data namespace is derived from its identity by a script",
    }),
    ...released(criteria("M13-pipeline-economy"), {
      "A job that was skipped after a failure does not pass":
        "fails when a selected job failed, was cancelled or was skipped because a job it needs failed",
    }),
    ...released(criteria("M14-testing-strategy"), {
      "A test job that ran no test fails":
        "fails when that suite executed zero tests",
    }),
    ...released(criteria("M15-contracts-errors"), {
      "A merged migration is not edited":
        "A gate in CI fails a change that modifies, renames or deletes a migration file the base branch already holds",
    }),
    ...released(criteria("M16-releases-versions"), {
      "A version is tagged once its own commit passed":
        "only once that commit's own required checks have passed",
    }),
  ] as readonly Evidence[],
} as const satisfies Record<string, readonly Evidence[]>;

/** The parts of the page in the evidence page's order. */
export const SAFEGUARD_EVIDENCE_OF: readonly {
  key: keyof typeof SAFEGUARD_EVIDENCE;
  title: string;
}[] = [
  { key: "mistakes", title: "Where a mistake is caught" },
  { key: "kinds", title: "Programs, agents and people" },
  { key: "ways", title: "The same risk with a hub" },
  { key: "practices", title: "Practices a team adopts" },
];
