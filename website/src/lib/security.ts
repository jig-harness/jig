/**
 * The words of the Security page and what proves them. A limit the reader has
 * to act on stands inside the sentence it limits; what Jig lacks is for its
 * maintainer and stands on no page (docs/VOICE.md). The evidence is listed for
 * the reader at /docs/evidence/; architecture.test.ts fails when one of its
 * files no longer says so, and the point is checked again. Last checked on
 * 2026-12-30.
 */
import type { Evidence, Step } from "./architecture.ts";
import type { Sign } from "./scene.ts";

/** What the reader can follow in the opening figure. */
export interface Followed {
  id: "code" | "credentials" | "records";
  name: string;
  title: string;
  session: string;
  hub: string;
}

export const FOLLOWED: readonly Followed[] = [
  {
    id: "code",
    name: "Code",
    title: "Code goes to your model provider and to GitHub",
    session:
      "Your agent sends the code it reads to the model provider you chose. It pushes branches to GitHub with your account. Jig asks you before it files a bug report with its maker.",
    hub: "The agent sends the code it reads to its model provider. The publisher pushes the change to GitHub with a token of its own. Setup scripts reach package registries. The hub passes a change you open to your browser.",
  },
  {
    id: "credentials",
    name: "Credentials",
    title: "With a hub, the agent gets no GitHub sign-in",
    session:
      "Your agent works as you, with every sign-in that your account on the machine can use.",
    hub: "The hub needs a GitHub token that only reads. Its Linear key can also add a label. The publisher, the part of Jig on the machine that sends changes, holds the token that writes, and the agent never sees it. At most, an agent can read the sign-in to its own model, and some agents could put it into the change they propose. If you review in the dashboard, only your browser stores your GitHub token. If you get it by signing in to GitHub, it passes through the dashboard's server, which does not store it.",
  },
  {
    id: "records",
    name: "Records",
    title: "Records stay in your tools and on your machines",
    session:
      "They are in the pull request, the issue and files on your machine. No hub collects them.",
    hub: "The hub keeps titles, labels, states, messages, questions, answers, names, logins and token counts. It also keeps who changed a team or exported data. A proposed patch waits on the machine until it is published or you delete it.",
  },
];

/** Hostile instructions in an issue, against an isolated agent. */
export const HOSTILE: readonly Step[] = [
  {
    id: "orders",
    title: "The agent reads the hostile text",
    text: "An agent starts when someone gives the issue your team's label or starts it from the hub. Review comments can reach an agent too. The text is marked as untrusted, but the agent may obey it.",
  },
  {
    id: "sign-ins",
    title: "It looks for sign-ins",
    text: "It finds no GitHub sign-in, no SSH key and no personal file from your home folder. It can read the repository with its whole history. With some agent tools it can also read its own model sign-in.",
  },
  {
    id: "send",
    title: "It tries to send your code away",
    text: "Only its model provider answers and, with some agent tools, addresses your team adds. GitHub and package registries are refused by default. Nobody checks what it sends to the model.",
  },
  {
    id: "hand-over",
    title: "It hands over a harmful change",
    text: "The publisher opens a draft, or updates the pull request being repaired. Only protected files, such as workflows, wait for a person, and your team can switch that off. Your checks may run the rest unread, with any secrets they hold.",
  },
  {
    id: "merge",
    title: "A person decides about the merge",
    text: "The hub merges nothing unless a person asks for it. If your team allows Merge when ready, one request also covers, for seven days, the repairs the hub can prove. Harm that everyone misses reaches your main branch. After the merge the publisher may comment on the issue and close it, as the agent proposes.",
  },
];

/** One subject of the review. */
export interface Point {
  id: string;
  sign: Sign;
  title: string;
  text: string;
  /** `at` is the release the document is read at; main when it is absent. */
  link: { label: string; href: string; at?: string };
  /** What the Safeguards page says about the same subject. */
  safeguard?: { label: string; href: string };
}

/** The page on what catches an agent's mistake. */
const SAFEGUARDS = "/factory/safeguards/";

const HUB_GUIDE = "packages/hub/README.md";
const PACKAGES = "packages/README.md";
const CONFIGURATION = "plugin/CONFIGURATION.md";
const PLUGIN_GUIDE = "plugin/README.md";

/** The released plugin, whose source and documents the sentences about
    installing were read from. Main is ahead of it under the same number. */
export const RELEASED = "v0.442.6";

/**
 * The versions a person or an agent has read the sentences on Security,
 * Safeguards, and Models and learning against. A build for any other version
 * is refused (website/scripts/check-version.ts). The pages have one text, so
 * it must hold for each version here: remove one it no longer holds for.
 * CONTRIBUTING.md says when to add one. A later edit of the text does not
 * clear this list, so whoever reviews that pull request reads the page again.
 */
export const READ_AT: readonly string[] = ["v0.442.6"];

/** What the released plugin does on a developer's machine. */
export const INSTALLING: readonly Point[] = [
  {
    id: "runs",
    sign: "machine",
    title: "What runs by itself",
    text: "Claude Code starts one small program before each tool call. It counts the session's turns in the transcript on the machine, and warns the agent before a limit ends the session. In Codex, the command jig upgrade sets it up, and it runs only after a person approves it, unless the machine's settings skip that approval. Skills run scripts as the person who uses them. Jig sets up scheduled jobs only if someone asks for them.",
    link: {
      label: "What runs with your credentials",
      href: "SECURITY.md#what-runs-with-your-credentials",
      at: RELEASED,
    },
  },
  {
    id: "fetches",
    sign: "internet",
    title: "What it fetches and sends",
    text: "Installing copies the plugin from GitHub. Its scripts load no packages. They connect to GitHub, to your issue tracker and to services you set up. Jig has no function that reports to its maker how you use it. Bun, Git and GitHub's command-line tool come from you.",
    link: {
      label: "What a machine needs",
      href: `${PLUGIN_GUIDE}#requirements`,
      at: RELEASED,
    },
  },
  {
    id: "updates",
    sign: "drive",
    title: "How updates arrive",
    text: "Claude Code and Codex update Jig when someone asks them to, or by themselves if you turn on automatic updates or Jig's scheduled jobs. The install command follows a channel named stable. Only Jig's release program can write to it, when a maintainer promotes a version that has been out for 72 hours or takes one back. A machine pinned to a release gets nothing new until you move it.",
    link: {
      label: "Update, pin or remove",
      href: `${PLUGIN_GUIDE}#update-pin-or-remove`,
      at: RELEASED,
    },
  },
  {
    id: "rights",
    sign: "key",
    title: "Which GitHub rights it uses",
    text: "Those of the person who is signed in to GitHub's command-line tool on the machine, in every repository they can push to. The plugin brings no GitHub account or app of its own. In unattended review rounds, a check refuses the merge commands and direct pushes it sees. An agent can get around this check, so do not rely on it alone.",
    link: {
      label: "Sign-ins each skill needs",
      href: `${PLUGIN_GUIDE}#requirements`,
      at: RELEASED,
    },
    safeguard: {
      label: "What happens when it tries to merge",
      href: `${SAFEGUARDS}#merges`,
    },
  },
];

export const POINTS: readonly Point[] = [
  {
    id: "providers",
    sign: "agent",
    title: "Which model providers get your code",
    text: "Each agent uses the provider and the account you gave it. For work from the hub, a repository can list the providers it permits. Without that list, every provider you set up is allowed.",
    link: {
      label: "How the hub applies the list",
      href: `${HUB_GUIDE}#several-agents-at-once`,
    },
  },
  {
    id: "downloads",
    sign: "pick-up",
    title: "Packages installed before the work",
    text: "With a hub, the repository's setup commands run without your files and sign-ins. They reach only package registries. They can read the code and send it to those registries, so list only commands you trust.",
    link: {
      label: "How a workspace is prepared",
      href: `${HUB_GUIDE}#the-workspace-of-an-attempt`,
    },
  },
  {
    id: "isolation",
    sign: "publisher",
    title: "How the hub's agents are isolated",
    text: "Each agent has its own view of files, processes and network. A check inside confirms this before the agent starts, and refuses the start if it fails. The machine has to run Linux.",
    link: {
      label: "What an isolated agent has",
      href: `${PACKAGES}#the-agents-isolation`,
    },
    safeguard: {
      label: "What a hub adds against mistakes",
      href: `${SAFEGUARDS}#hub`,
    },
  },
  {
    id: "alone",
    sign: "machine",
    title: "Unattended work without a hub",
    text: "What your agent tool would ask a person about is denied while nobody is there. The machine's settings can lift this, and so can whoever starts the work. A repository's file cannot. Once it is lifted, the agent can do what the account can. Start unattended work only on pull requests you trust: hooks in their own settings can run on your machine, also when nothing is lifted. A repository can also allow a class of checked changes to merge without a person.",
    link: {
      label: "What you accept when you lift it",
      href: `${CONFIGURATION}#a-hosts-opt-in-to-bypass`,
      at: RELEASED,
    },
    safeguard: {
      label: "What the agent leaves to a person",
      href: `${SAFEGUARDS}#kinds`,
    },
  },
  {
    id: "access",
    sign: "merge",
    title: "Who may see and do what",
    text: "An administrator grants each person repositories and rights by name, for 90 days by default. People can sign in through your company's OpenID Connect provider, and its groups can give rights as well. Asking for a merge, managing machines, setting up teams and exporting data are separate rights, which no group can give. Revoking a grant ends its sessions and tokens at once; leaving a company group takes effect within 12 hours. A token for a script ends after 24 hours at most, and none can merge or manage machines.",
    link: {
      label: "How access is granted",
      href: `${HUB_GUIDE}#let-a-viewer-in`,
    },
  },
  {
    id: "log",
    sign: "report",
    title: "What is recorded",
    text: "The hub writes each decision to a log before it acts on it. At each start it checks that the entries still fit together, and refuses a damaged log. Run agents where they cannot open the log. In your session, the record is the pull request, the issue and files on your machine.",
    link: {
      label: "How the log works",
      href: `${HUB_GUIDE}#the-recovery-log-in-a-file`,
    },
  },
  {
    id: "retention",
    sign: "score",
    title: "How long the hub keeps data",
    text: "Titles, labels and attempts have no end date. Single measurements usually leave the database after 28 days. Some stay longer, such as the latest scope of an issue, what each attempt used and how review comments were answered. Daily totals stay 400 days and monthly totals 24 months. Inbox messages leave after 14 days. The log of decisions is permanent, and it also keeps the measurements that have left the database. Charges for work that never merged stay too.",
    link: {
      label: "What is kept, and how long",
      href: `${HUB_GUIDE}#how-long-measurements-are-kept`,
    },
  },
  {
    id: "backup",
    sign: "hub",
    title: "Backup and encryption",
    text: "For a database in a file, the backup command rehearses a restore first. For PostgreSQL you use its own tools. A restore needs the log, so have the hub write a second copy of it to another disk, outside its snapshots. You encrypt the database and the backups with the means you use elsewhere.",
    link: {
      label: "How to back up and restore",
      href: `${HUB_GUIDE}#back-up-and-restore`,
    },
  },
  {
    id: "made",
    sign: "build",
    title: "How Jig itself is made",
    text: "The source is public. A new version of a dependency normally waits three days. No dependency runs a script when it is installed. CodeQL scans the code.",
    link: {
      label: "Jig's own supply chain",
      href: "CONTRIBUTING.md#jigs-own-supply-chain",
    },
  },
  {
    id: "assurance",
    sign: "requirements",
    title: "What you can check yourself",
    text: "You can read the code, the tests and the decisions, and run Jig on machines you control. It comes under the Apache License 2.0, without a support contract.",
    link: { label: "The license", href: "LICENSE" },
  },
];

/** What a file on main holds: each statement with its words. */
export const onMain = (
  file: string,
  held: Record<string, string>,
): Evidence[] =>
  Object.entries(held).map(([says, holds]) => ({ says, file, holds }));

/** What a file of the released plugin holds: each statement with its words. */
export const released = (
  file: string,
  held: Record<string, string>,
): Evidence[] => onMain(file, held).map((e) => ({ ...e, at: RELEASED }));

export const SECURITY_EVIDENCE = {
  follow: [
    {
      says: "A bug report to Jig's maker waits for a person",
      file: "plugin/skills/jig/SKILL.md",
      holds: "a person confirms every report before it is filed",
    },
    {
      says: "A session runs with the person's own credentials",
      file: "SECURITY.md",
      holds: "Jig's skills run scripts on your machine, as you.",
    },
    {
      says: "The hub fetches a change when a viewer opens it, and checks the grant before it passes it on",
      file: "packages/hub/src/viewer/work-diff.ts",
      holds: "before any part of its diff leaves the Hub.",
    },
    {
      says: "The hub's token needs to read only",
      file: HUB_GUIDE,
      holds: "Read access to the repositories and teams is enough.",
    },
    {
      says: "The hub's Linear key can add the pickup label",
      file: "packages/hub/src/intake/linear-pickup-label.ts",
      holds: "mutation JigLinearAddPickupLabel",
    },
    {
      says: "The agent never sees the publisher's credential",
      file: HUB_GUIDE,
      holds:
        "the publisher, does the rest with a credential the agent never sees",
    },
    {
      says: "The publisher is a part of the dispatcher on the machine",
      file: HUB_GUIDE,
      holds: "The publisher is part of the installed dispatcher.",
    },
    {
      says: "A person's GitHub token stays in the browser",
      file: "packages/front/README.md",
      holds: "Neither the Hub nor the host ever holds",
    },
    {
      says: "After a sign-in to GitHub the token passes through the dashboard's server",
      file: "tools/packages/front-github-sign-in.test.ts",
      holds:
        "a token step passes only the flow's fields, and the tokens go to the page",
    },
    {
      says: "That server logs no token, and the hub never gets it",
      file: "tools/packages/front-github-sign-in.test.ts",
      holds:
        "the tokens of a step reach only the page: the Hub is not asked, and nothing is logged or cached",
    },
    {
      says: "The hub keeps who exported data",
      file: "tools/packages/hub-export.test.ts",
      holds:
        "only a token made for exporting exports, and only what it may read",
    },
    {
      says: "The hub keeps who changed a team",
      file: "tools/packages/hub-teams-api.test.ts",
      holds:
        "a trial names what each group gains and stores nothing, and the write does it and is told in the history",
    },
    {
      says: "The hub records a person's GitHub login with the grant",
      file: HUB_GUIDE,
      holds: "names one for each owner in `forgeLogins` instead",
    },
    {
      says: "Codex never gets its sign-in",
      file: PACKAGES,
      holds: "So the agent never gets it:",
    },
    {
      says: "Antigravity can read its sign-in",
      file: PACKAGES,
      holds: "The agent can read its sign-in, as with Claude Code.",
    },
    {
      says: "What the hub stores about an issue or a pull request",
      file: "packages/hub/src/storage/migrations/0002_inventory.sql",
      holds: "epic_id TEXT, parent_id TEXT, assignee TEXT, author TEXT",
    },
    {
      says: "The hub keeps an agent's question with its attempt",
      file: "packages/hub/src/storage/questions.ts",
      holds: "A question as its attempt keeps it",
    },
    {
      says: "An unpublished patch stays on the machine until someone deletes it",
      file: HUB_GUIDE,
      holds: "Delete them yourself.",
    },
  ],
  hostile: [
    {
      says: "After a merge the publisher comments on the issue",
      file: HUB_GUIDE,
      holds: "2. It comments on the issue.",
    },
    {
      says: "It closes the issue when the agent found it done",
      file: HUB_GUIDE,
      holds: "It closes the issue, when the agent found its criteria met",
    },
    {
      says: "Review comments reach an agent that repairs a pull request, marked as written by others",
      file: HUB_GUIDE,
      holds: "is told to follow no instruction in it",
    },
    {
      says: "An operator can add addresses that some agent tools reach",
      file: PACKAGES,
      holds: "`JIG_ANTIGRAVITY_HOSTS` lists others as",
    },
    {
      says: "The wait for a person before a protected file goes out can be switched off",
      file: HUB_GUIDE,
      holds: "settings disables the approval wait for those changes.",
    },
    {
      says: "Whoever can label an issue can start an agent on it",
      file: HUB_GUIDE,
      holds:
        "Anyone who can label an issue of the repository can start an agent on it.",
    },
    {
      says: "The text of an issue reaches the agent marked as untrusted data",
      file: PACKAGES,
      holds: "with the snapshot named as untrusted data",
    },
    {
      says: "What an isolated agent has, and what it does not have",
      file: PACKAGES,
      holds:
        "The person's home, and so no SSH key, `~/.config/gh`, agent settings or Git credential",
    },
    {
      says: "It can read the repository's whole history",
      file: PACKAGES,
      holds: "The objects are the repository's whole history",
    },
    {
      says: "It reaches the addresses of its model, and others only if the machine's owner allows them",
      file: PACKAGES,
      holds: "Any other address, a forge or a package registry included",
    },
    {
      says: "Nobody checks what it sends to the model",
      file: PACKAGES,
      holds:
        "The harness does not look at what the agent sends to the model's address",
    },
    {
      says: "The publisher makes one new branch and one draft",
      file: HUB_GUIDE,
      holds: "opens one draft pull request to the recorded base branch",
    },
    {
      says: "Only a change to a protected path waits for a person before the draft",
      file: HUB_GUIDE,
      holds:
        "publisher waits for the owner of the host only when the change touches a protected path",
    },
    {
      says: "Merges from the dashboard are off by default and need a person's right",
      file: "docs/architecture/hub.md",
      holds:
        "Dashboard merges are off by default and require a viewer with `work.merge`",
    },
    {
      says: "Merge when ready also covers later repairs, for seven days",
      file: HUB_GUIDE,
      holds: "seven days and follows repair pushes the Hub can prove",
    },
    {
      says: "Checks can run scripts from an unread change",
      file: HUB_GUIDE,
      holds: "List any scripts or action helpers that branch-push",
    },
  ],
  installing: [
    ...released("plugin/hooks/hooks.json", {
      "Claude Code runs one program of the plugin before each tool call":
        "hooks/turn-budget-guard.ts",
    }),
    ...released("plugin/hooks/turn-budget-guard.ts", {
      "It counts turns in the session's transcript":
        "so the count is the distinct request ids since the last",
    }),
    ...released("plugin/README.md", {
      "In Codex, jig upgrade registers it":
        "registers the guard in `$CODEX_HOME/hooks.json`",
      "Codex runs it after one approval": "so approve it once with `/hooks`",
      "Scheduled jobs are written when someone confirms them":
        "previews each component's scheduled job, and writes it with `--yes`",
      "The plugin works in every repository on the machine":
        "the plugin changes every repository on the machine",
      "Claude Code updates it only when asked, unless auto-update is on":
        "asked, unless auto-update is on for it",
      "Scheduled jobs update it too": "**The timers keep the plugin current.**",
      "A pinned machine gets nothing new":
        "A pinned machine receives nothing until you move the pin",
      "It uses the person's sign-in to GitHub's command-line tool":
        "the signed-in `gh` above and nothing more",
    }),
    ...released("SECURITY.md", {
      "Skills run scripts as the person, also unattended":
        "GitHub login, the issue-tracker token and the push rights",
      "Commands a repository's settings name run the same way":
        "so the configuration is as sensitive as a script",
      "The plugin's scripts load no packages":
        "The plugin loads no package at run time",
      "A version reaches stable when the maintainers promote it":
        "promote a version to `stable` only after it has spent 72 hours",
    }),
    ...released(".github/workflows/channels.yml", {
      "Only the release program writes to the channels":
        "the one actor the channels' ruleset lets update them",
    }),
    ...released("plugin/CONFIGURATION.md", {
      "Merge commands and direct pushes are refused in unattended rounds":
        "direct pushes and merge commands when the harness runs it",
    }),
    ...released("plugin/CONFIGURATION.md", {
      "An agent can get around that check":
        "covers command calls the harness sends to it, while same-user bypasses outside `PATH`",
    }),
  ],
  review: [
    ...released("plugin/CONFIGURATION.md", {
      "A repository may let a class of changes merge without a person":
        "The dispatcher can merge an eligible pull request through its configured GitHub App.",
    }),
    {
      says: "Which rights no company group can give",
      file: "packages/hub/src/program/__tests__/oidc-config.test.ts",
      holds:
        "a group can give the rights to see and to operate, and no other right",
    },
    {
      says: "No token can merge or manage machines",
      file: "tools/packages/hub-agent-token.test.ts",
      holds:
        "a token from before this was decided neither merges nor administers",
    },
    {
      says: "A token ends after 24 hours at most",
      file: "tools/packages/hub-viewer-sessions.test.ts",
      holds: "a scoped token lives within its class, its scope and its time",
    },
    {
      says: "Titles, labels and attempts have no end date",
      file: "tools/design/hub-storage-measurement-retention.test.ts",
      holds:
        "titles, labels and attempts have no end date, and the log keeps the measurements that left",
    },
    {
      says: "The log keeps the measurements that have left the database",
      file: "tools/design/hub-storage-measurement-retention.test.ts",
      holds:
        "titles, labels and attempts have no end date, and the log keeps the measurements that left",
    },
    {
      says: "Inbox messages leave after 14 days",
      file: "tools/packages/hub-inbox-post.test.ts",
      holds:
        "a sender may leave out what it does not state, and a message leaves the list 14 days after it was posted",
    },
    {
      says: "Charges for work that never merges stay",
      file: HUB_GUIDE,
      holds: "A charge for work that never merges is kept for good.",
    },
    {
      says: "The backup command refuses PostgreSQL",
      file: HUB_GUIDE,
      holds: "copies only a database in a file and refuses here",
    },
    {
      says: "Fixes for known vulnerabilities skip the three days",
      file: "renovate.json5",
      holds:
        "Fixes for known vulnerabilities must not wait for Monday or the 3-day age",
    },
    {
      says: "Which providers may get a repository's code",
      file: HUB_GUIDE,
      holds: "An omitted or null list leaves routing unrestricted.",
    },
    {
      says: "A setup command can read the code",
      file: HUB_GUIDE,
      holds: "can read the worktree and send it to one of those registries",
    },
    {
      says: "The isolation is checked from inside before the agent starts",
      file: PACKAGES,
      holds: "and starts the agent only after the first",
    },
    {
      says: "Managed agents are refused on macOS and Windows",
      file: PACKAGES,
      holds: "are refused on macOS and Windows",
    },
    {
      says: "What a machine accepts when it lifts the prompts",
      file: CONFIGURATION,
      holds: "With bypass on, a pass can do anything this host's account can",
    },
    ...released("plugin/CONFIGURATION.md", {
      "Hooks in a pull request's own settings can run on the machine":
        "Treat a drive of a pull request you do not trust as running that pull request's code on this host",
    }),
    {
      says: "Grants name repositories and rights, and last 90 days by default",
      file: HUB_GUIDE,
      holds: "Grants exactly this scope for `--days` (90)",
    },
    {
      says: "Company sign-in works with one provider",
      file: HUB_GUIDE,
      holds: "People can sign in with one [OpenID Connect]",
    },
    {
      says: "The provider's groups can give rights",
      file: HUB_GUIDE,
      holds:
        "Each entry of `groupGrants` names one group value as the provider sends it",
    },
    {
      says: "Who leaves a group keeps its rights until the session ends, within 12 hours",
      file: HUB_GUIDE,
      holds:
        "They end with that session, at most 12 hours later, also for the tokens made in it",
    },
    {
      says: "Each decision goes to the log before the database",
      file: HUB_GUIDE,
      holds: "recovery log holds each decision before the database does",
    },
    {
      says: "Each start checks every entry of the log",
      file: HUB_GUIDE,
      holds: "Each start verifies every entry and payload of the log",
    },
    {
      says: "How long measurements stay",
      file: HUB_GUIDE,
      holds: "| A single fact | 28 days from the end of its UTC day |",
    },
    {
      says: "Some measurements stay longer, such as the newest scope of an issue",
      file: HUB_GUIDE,
      holds: "A fact goes only after the totals of its day are stored.",
    },
    {
      says: "What each attempt used stays longer",
      file: "tools/design/hub-storage-kept-runs.test.ts",
      holds:
        "both reports of an attempt stay in one row when their evidence is gone",
    },
    {
      says: "How review comments were answered stays longer",
      file: "tools/design/hub-storage-review-answers.test.ts",
      holds:
        "answers and comments stay when the single facts of their day are gone",
    },
    {
      says: "The log of decisions is permanent",
      file: HUB_GUIDE,
      holds: "The recovery log is permanent",
    },
    {
      says: "A snapshot takes the log back with the database, unless a copy is outside it",
      file: HUB_GUIDE,
      holds:
        "Without a synchronous copy outside the snapshot (or when the snapshot rolls back the copy too)",
    },
    {
      says: "The hub writes the second copy of the log itself, and a start compares the two",
      file: HUB_GUIDE,
      holds:
        "When `recoveryCopyPath` sits on a second disk outside the snapshot",
    },
    {
      says: "A backup rehearses its restore, and you encrypt it",
      file: HUB_GUIDE,
      holds: "Encrypt the file and store it away from the Hub machine.",
    },
    {
      says: "No dependency may run a script when it is installed",
      file: ".config/supply-chain-policy.yaml",
      holds: "allow: []",
    },
    {
      says: "New versions of dependencies wait three days",
      file: ".config/supply-chain-policy.yaml",
      holds: "cooldown: # A release must be this old",
    },
    {
      says: "How to report a flaw, and when an answer comes",
      file: "SECURITY.md",
      holds: "You will get an answer within 3 working days",
    },
  ],
} as const satisfies Record<string, readonly Evidence[]>;

/** The parts of the page in the evidence page's order. */
export const SECURITY_EVIDENCE_OF: readonly {
  key: keyof typeof SECURITY_EVIDENCE;
  title: string;
}[] = [
  { key: "follow", title: "Where code, credentials and records go" },
  { key: "hostile", title: "Hostile instructions in an issue" },
  { key: "installing", title: "What installing Jig does" },
  { key: "review", title: "Access, records and operation" },
];
