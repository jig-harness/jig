/**
 * The words of the Security page and what proves them. Each point states its
 * own gap. The evidence is listed for the reader at /docs/evidence/;
 * architecture.test.ts fails when one of its files no longer says so, and the
 * point is checked again. Last checked on 2026-12-24.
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
  gap: string;
}

export const FOLLOWED: readonly Followed[] = [
  {
    id: "code",
    name: "Code",
    title: "Code goes to your model provider and to GitHub",
    session:
      "Your agent sends the code it reads to the model provider you chose. It pushes branches to GitHub with your account.",
    hub: "The same, and setup scripts reach package registries. The hub passes a change you open to your browser.",
    gap: "We found nothing that sends your code to Jig's maker or keeps it on the hub, but a bug report or an agent's question can quote it. No network test confirms this.",
  },
  {
    id: "credentials",
    name: "Credentials",
    title: "With a hub, the agent gets no GitHub sign-in",
    session:
      "Your agent works as you, with every sign-in that your account on the machine can use.",
    hub: "The hub needs a GitHub token that only reads. Its Linear key can also add a label. The publisher, a separate program on the machine, holds the token that writes.",
    gap: "With Claude Code or Antigravity, the agent can read its own model sign-in and could disguise it in its change. Your browser may keep a GitHub token that acts as you.",
  },
  {
    id: "records",
    name: "Records",
    title: "Records stay in your tools and on your machines",
    session:
      "They are in the pull request, the issue and files on your machine. No hub collects them.",
    hub: "The hub keeps titles, states, messages, questions, answers, names, logins and token counts. Proposed patches wait on the machine.",
    gap: "The hub has no complete way to erase one person's data. A patch that was never published stays until you delete it.",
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
    text: "The hub merges nothing unless a person asks for it. If your team allows Merge when ready, one request also covers what agents push in the next seven days. Harm that everyone misses reaches your main branch. After the merge the publisher may comment on the issue and close it, as the agent proposes.",
  },
];

/** One line of the review: what holds, and beside it what is missing. */
export interface Point {
  id: string;
  sign: Sign;
  title: string;
  holds: string;
  gap: string;
  /** `at` is the release the document is read at; main when it is absent. */
  link: { label: string; href: string; at?: string };
}

const HUB_GUIDE = "packages/hub/README.md";
const PACKAGES = "packages/README.md";
const CONFIGURATION = "plugin/CONFIGURATION.md";
const PLUGIN_GUIDE = "plugin/README.md";

/** The released plugin, whose source and documents the sentences about
    installing were read from. Main is ahead of it under the same number. */
const RELEASED = "v0.442.6";

/** What the released plugin does on a developer's machine. */
export const INSTALLING: readonly Point[] = [
  {
    id: "runs",
    sign: "machine",
    title: "What runs by itself",
    holds:
      "Claude Code starts one small program before each tool call. It counts the session's turns in the transcript on the machine, and warns the agent before a limit ends the session. Codex runs it only after a person approves it.",
    gap: "Skills run scripts as the person who uses them, and some work on unattended. Jig can also set up scheduled jobs, if someone asks it to. Commands your repository names in Jig's settings run the same way.",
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
    holds:
      "Installing copies the plugin from GitHub. Its scripts load no packages. They connect to GitHub, to your issue tracker and to services you set up. We found nothing that reports how you use Jig to its maker.",
    gap: "No network test confirms this. You install Bun, Git and GitHub's command-line tool yourself, and most skills do not check their versions.",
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
    holds:
      "Claude Code and Codex update Jig when someone asks them to. The install command follows a channel named stable. Only Jig's release program can write to it, when a maintainer promotes a version that has been out for 72 hours or takes one back.",
    gap: "Claude Code's automatic updates, once turned on, and Jig's scheduled jobs, once set up, bring new versions without asking. Nobody in your team has approved that code. A machine pinned to a release tag gets nothing new until you move it.",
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
    holds:
      "Those of the person who is signed in to GitHub's command-line tool on the machine. The plugin brings no GitHub account or app of its own. In unattended review rounds it refuses merge commands and direct pushes.",
    gap: "An agent can get around that refusal. An unattended agent has the rights of that person in every repository they can push to.",
    link: {
      label: "Sign-ins each skill needs",
      href: `${PLUGIN_GUIDE}#requirements`,
      at: RELEASED,
    },
  },
];

export const POINTS: readonly Point[] = [
  {
    id: "providers",
    sign: "agent",
    title: "Which model providers get your code",
    holds:
      "Each agent uses the provider and the account you gave it. For work from the hub, a repository can list the providers it permits.",
    gap: "The list does not bind a session you start yourself. Without the list, the hub allows every provider you set up.",
    link: {
      label: "How the hub applies the list",
      href: `${HUB_GUIDE}#several-agents-at-once`,
    },
  },
  {
    id: "downloads",
    sign: "pick-up",
    title: "Packages installed before the work",
    holds:
      "With a hub, the repository's setup commands run without your files and sign-ins. They reach only package registries.",
    gap: "An install script can read the code and send it to one of those registries. List only commands you trust.",
    link: {
      label: "How a workspace is prepared",
      href: `${HUB_GUIDE}#the-workspace-of-an-attempt`,
    },
  },
  {
    id: "isolation",
    sign: "publisher",
    title: "How the hub's agents are isolated",
    holds:
      "Each agent has its own view of files, processes and network. A check inside confirms this before the agent starts, and refuses the start if it fails.",
    gap: "It works on Linux only, and managed agents do not run elsewhere. No filter limits which system calls an agent makes.",
    link: {
      label: "What an isolated agent has",
      href: `${PACKAGES}#the-agents-isolation`,
    },
  },
  {
    id: "alone",
    sign: "machine",
    title: "Unattended work without a hub",
    holds:
      "What your agent tool would ask a person about is denied while nobody is there. The machine's settings can lift this, and so can whoever starts the work. A repository's file cannot.",
    gap: "Once lifted, the agent can do anything the account can. Hooks in a pull request's own settings can run on your machine even without that. A repository can also allow some checked changes to merge without a person.",
    link: {
      label: "What you accept when you lift it",
      href: `${CONFIGURATION}#a-hosts-opt-in-to-bypass`,
    },
  },
  {
    id: "access",
    sign: "merge",
    title: "Who may see and do what",
    holds:
      "An administrator grants each person repositories and rights by name, for 90 days by default. Revoking a grant ends its sessions and tokens at once. Asking for a merge is a separate right.",
    gap: "There is no single sign-on. The program supplied for sign-in relies on a Tailscale network.",
    link: {
      label: "How access is granted",
      href: `${HUB_GUIDE}#let-a-viewer-in`,
    },
  },
  {
    id: "log",
    sign: "report",
    title: "What is recorded",
    holds:
      "The hub writes each decision to a log before it acts on it. At each start it checks every entry and refuses a log with a lost or changed one.",
    gap: "Without a hub there is no such log. With one, a program under the hub's own account can rewrite it. Without a second copy, a restored disk snapshot can undo entries unnoticed. We found no command that prints an audit trail.",
    link: {
      label: "How the log works",
      href: `${HUB_GUIDE}#the-recovery-log-in-a-file`,
    },
  },
  {
    id: "retention",
    sign: "score",
    title: "How long the hub keeps data",
    holds:
      "Single measurements stay 28 days, daily totals 400 days and monthly totals 24 months. Inbox messages leave after 14 days.",
    gap: "Measurements that open work needs stay longer, and charges for work that never merges stay for good. The log of decisions is permanent.",
    link: {
      label: "What is kept, and how long",
      href: `${HUB_GUIDE}#how-long-measurements-are-kept`,
    },
  },
  {
    id: "backup",
    sign: "hub",
    title: "Backup and encryption",
    holds:
      "For a database in a file, the backup command rehearses a restore first. PostgreSQL needs its own tools. A second copy of the log can stand on another disk.",
    gap: "The hub encrypts neither its database nor its backups. You provide that. If the only log is lost, the hub cannot be restored.",
    link: {
      label: "How to back up and restore",
      href: `${HUB_GUIDE}#back-up-and-restore`,
    },
  },
  {
    id: "made",
    sign: "build",
    title: "How Jig itself is made",
    holds:
      "The source is public. A new version of a dependency waits three days, unless it fixes a known flaw. No dependency runs a script when it is installed. CodeQL scans the code.",
    gap: "Jig has one maintainer, and agents write most of its changes. Releases of the plugin are not signed and come without a list of components (SBOM).",
    link: {
      label: "Jig's own supply chain",
      href: "CONTRIBUTING.md#jigs-own-supply-chain",
    },
  },
  {
    id: "assurance",
    sign: "requirements",
    title: "What nobody has confirmed",
    holds:
      "You can read the code, the tests and the decisions yourself, and run Jig on machines you control.",
    gap: "We know of no certification, outside audit or penetration test of Jig. The license gives no warranty, and there is no support contract.",
    link: { label: "The license", href: "LICENSE" },
  },
];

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
      says: "A person's GitHub token stays in the browser",
      file: "packages/front/README.md",
      holds: "Neither the Hub nor the host ever holds",
    },
    {
      says: "The hub records a person's GitHub login with the grant",
      file: HUB_GUIDE,
      holds: "names one for each owner in `forgeLogins` instead",
    },
    {
      says: "An agent could disguise its model sign-in in a proposal",
      file: PACKAGES,
      holds: "but could disguise it in a proposal",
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
    {
      says: "Nothing offers an administrator the removal of a recorded reason",
      file: HUB_GUIDE,
      holds:
        "No viewer route serves them and no administrator command calls them yet",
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
      says: "It reaches the address of its model and no other",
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
    {
      says: "Claude Code runs one program of the plugin before each tool call",
      file: "plugin/hooks/hooks.json",
      holds: "hooks/turn-budget-guard.ts",
      at: RELEASED,
    },
    {
      says: "It counts turns in the session's transcript",
      file: "plugin/hooks/turn-budget-guard.ts",
      holds: "so the count is the distinct request ids since the last",
      at: RELEASED,
    },
    {
      says: "Codex runs it after one approval",
      file: "plugin/README.md",
      holds: "so approve it once with `/hooks`",
      at: RELEASED,
    },
    {
      says: "Scheduled jobs are written when someone confirms them",
      file: "plugin/README.md",
      holds:
        "previews each component's scheduled job, and writes it with `--yes`",
      at: RELEASED,
    },
    {
      says: "Skills run scripts as the person, also unattended",
      file: "SECURITY.md",
      holds: "GitHub login, the issue-tracker token and the push rights",
      at: RELEASED,
    },
    {
      says: "Commands a repository's settings name run the same way",
      file: "SECURITY.md",
      holds: "so the configuration is as sensitive as a script",
      at: RELEASED,
    },
    {
      says: "The plugin's scripts load no packages",
      file: "SECURITY.md",
      holds: "The plugin loads no package at run time",
      at: RELEASED,
    },
    {
      says: "The plugin works in every repository on the machine",
      file: "plugin/README.md",
      holds: "the plugin changes every repository on the machine",
      at: RELEASED,
    },
    {
      says: "Claude Code updates it only when asked, unless auto-update is on",
      file: "plugin/README.md",
      holds: "asked, unless auto-update is on for it",
      at: RELEASED,
    },
    {
      says: "Scheduled jobs update it too",
      file: "plugin/README.md",
      holds: "**The timers keep the plugin current.**",
      at: RELEASED,
    },
    {
      says: "A version reaches stable when the maintainers promote it",
      file: "SECURITY.md",
      holds: "promote a version to `stable` only after it has spent 72 hours",
      at: RELEASED,
    },
    {
      says: "Only the release program writes to the channels",
      file: ".github/workflows/channels.yml",
      holds: "the one actor the channels' ruleset lets update them",
      at: RELEASED,
    },
    {
      says: "A pinned machine gets nothing new",
      file: "plugin/README.md",
      holds: "A pinned machine receives nothing until you move the pin",
      at: RELEASED,
    },
    {
      says: "It uses the person's sign-in to GitHub's command-line tool",
      file: "plugin/README.md",
      holds: "the signed-in `gh` above and nothing more",
      at: RELEASED,
    },
    {
      says: "Merge commands and direct pushes are refused, with gaps",
      file: "plugin/CONFIGURATION.md",
      holds: "direct pushes and merge commands when the harness runs it",
      at: RELEASED,
    },
  ],
  review: [
    {
      says: "A repository may let a class of changes merge without a person",
      file: "docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md",
      holds:
        "A person merges by default. A repository may delegate a class of pull",
    },
    {
      says: "Hooks in a pull request's settings can run in unattended work",
      file: CONFIGURATION,
      holds:
        "hooks there run and a `permissions.defaultMode` of `acceptEdits` applies",
    },
    {
      says: "A restored snapshot can take back the log unnoticed",
      file: HUB_GUIDE,
      holds:
        "Never start a Hub from a snapshot of a whole disk or virtual machine.",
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
      says: "A setup script can send the code to an allowed registry",
      file: HUB_GUIDE,
      holds: "can read the worktree and send it to one of those registries",
    },
    {
      says: "The isolation is checked from inside before the agent starts",
      file: PACKAGES,
      holds: "and starts the agent only after the first",
    },
    {
      says: "No filter limits system calls",
      file: PACKAGES,
      holds: "No filter limits which system calls the agent makes.",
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
    {
      says: "Grants name repositories and rights, and last 90 days by default",
      file: HUB_GUIDE,
      holds: "Grants exactly this scope for `--days` (90)",
    },
    {
      says: "Company sign-in is designed and not built",
      file: "design/hub-enterprise-auth.md",
      holds: "Not built: any OpenID Connect",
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
      says: "The hub's own account could change the log",
      file: "packages/hub/src/recovery-log/sqlite.sql",
      holds: "No server keeps the Hub's account from changing an entry.",
    },
    {
      says: "How long measurements stay",
      file: HUB_GUIDE,
      holds: "| A single fact | 28 days from the end of its UTC day |",
    },
    {
      says: "The log of decisions is permanent",
      file: HUB_GUIDE,
      holds: "The recovery log is permanent",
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
      says: "One maintainer decides, and agents write most changes",
      file: "GOVERNANCE.md",
      holds: "Agents write most of Jig's changes",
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
  { key: "review", title: "What holds and what is missing" },
];
