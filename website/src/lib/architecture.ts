/**
 * The words of the figures on Architecture and With a hub, and what proves
 * them. Each names the tests, proofs or documents that hold it, listed for
 * the reader at /docs/evidence/. architecture.test.ts fails when one of them
 * is renamed or removed, so the figure is checked again.
 */
import type { Sign, Tone } from "./scene.ts";

export interface Evidence {
  /** What it shows, for the reader. */
  says: string;
  file: string;
  /** A test's whole title (after its last placeholder), a theorem's name, or
      a sentence that must stand in it. */
  holds: string;
}

export interface Step {
  id: string;
  title: string;
  text: string;
}

/** What each part of the map does and holds (components/architecture/Parts.astro).
    The rights are docs/architecture/hub.md § Who can act. */
export interface Part {
  id: string;
  name: string;
  sign: Sign;
  tone: Tone;
  /** Where the panel says it stands. */
  where: string;
  title: string;
  text: string;
  facts: readonly { name: string; value: string }[];
}

const SESSION = "In your session";
const HUB = "With a hub";

export const SESSION_PARTS: readonly Part[] = [
  {
    id: "you",
    name: "You",
    sign: "merge",
    tone: "amber",
    where: SESSION,
    title: "You start the agent",
    text: "You give it an issue, answer what it asks and decide about the merge. No server runs.",
    facts: [
      { name: "Decides", value: "What to build, and when to merge" },
      { name: "Holds", value: "Your own sign-ins, which the agent uses" },
    ],
  },
  {
    id: "agent",
    name: "Your agent",
    sign: "agent",
    tone: "accent",
    where: SESSION,
    title: "Your agent does the work as you",
    text: "It runs on your machine and follows the rules of the repository. It writes the code, opens the pull request and answers the review.",
    facts: [
      {
        name: "Keeps",
        value: "Its records, on your machine and in the checkout",
      },
      {
        name: "Holds",
        value: "Nothing of its own. It acts with your sign-ins",
      },
      {
        name: "Limit",
        value: "Publishes only where no hub manages the repository",
      },
    ],
  },
  {
    id: "forge",
    name: "GitHub",
    sign: "open",
    tone: "blue",
    where: SESSION,
    title: "GitHub shows the change to your team",
    text: "The pull request holds the commits, the review and every answer. The issue may be in GitHub, Linear or Jira.",
    facts: [
      { name: "Keeps", value: "The issue, the commits, the review" },
      { name: "Runs", value: "Your team's checks" },
    ],
  },
];

export const HUB_PARTS: readonly Part[] = [
  {
    id: "viewer",
    name: "You",
    sign: "merge",
    tone: "amber",
    where: HUB,
    title: "You decide in the dashboard",
    text: "You see the work of the repositories you were given access to. With further rights you answer questions, hold or stop work, and ask for a merge.",
    facts: [
      { name: "Decides", value: "Questions, approvals and merges" },
      {
        name: "Limit",
        value:
          "Asking for a merge needs a right of its own, and starts switched off",
      },
    ],
  },
  {
    id: "hub",
    name: "The hub",
    sign: "hub",
    tone: "accent",
    where: "With a hub · a server your team runs",
    title: "The hub hands out the work and permits each write",
    text: "It reads issues and pull requests and offers work to a machine. An administrator decides which repositories, machines and people it knows.",
    facts: [
      {
        name: "Keeps",
        value: "Every decision, in a log and a database",
      },
      {
        name: "Holds",
        value:
          "Access to read. When a person starts a Linear issue from the hub, it can add the label",
      },
      { name: "Limit", value: "Runs no agent and writes no code" },
    ],
  },
  {
    id: "worker",
    name: "Worker",
    sign: "agent",
    tone: "accent",
    where: "With a hub · on a machine",
    title: "A worker writes the code and cannot publish it",
    text: "It is an agent with one task, in a checkout of its own that is closed off from the network. It returns a proposal or a question.",
    facts: [
      { name: "May", value: "Read the task and change files" },
      { name: "Holds", value: "No GitHub sign-in" },
      { name: "Limit", value: "One task, then it ends" },
    ],
  },
  {
    id: "publisher",
    name: "Publisher",
    sign: "publisher",
    tone: "accent",
    where: "With a hub · on the same machine",
    title: "The publisher sends the result",
    text: "This program is separate from the worker. It pushes the branch, opens the pull request and replies to reviews, and asks the hub before each write.",
    facts: [
      {
        name: "Holds",
        value: "The access that writes to GitHub and the tracker",
      },
      { name: "Limit", value: "Writes only where and what the hub permitted" },
      { name: "Waits", value: "For a person, when a protected file changed" },
    ],
  },
  {
    id: "forge-hub",
    name: "GitHub",
    sign: "open",
    tone: "blue",
    where: HUB,
    title: "GitHub stays the place of the code",
    text: "Commits, reviews and checks stay where your team reads them. The hub learns of a change there and decides what comes next.",
    facts: [
      { name: "Keeps", value: "The commits, the review, the checks" },
      {
        name: "Refuses",
        value: "A merge when the branch moved after the request",
      },
    ],
  },
];

/** The words of each figure that plays in steps. */
export const STEPS = {
  journey: [
    {
      id: "offered",
      title: "The hub offers an issue",
      text: "It reads the issue from the tracker, sees that nothing holds it back, and offers it to a machine.",
    },
    {
      id: "claimed",
      title: "A machine claims it",
      text: "The hub writes down which machine has the issue and until when. Where the team has set it up, the tracker shows the issue as in progress.",
    },
    {
      id: "built",
      title: "A worker makes the change",
      text: "It works on a copy of the issue that no longer changes. The proposed patch stays on the machine, and the hub keeps its fingerprint.",
    },
    {
      id: "published",
      title: "The publisher opens a draft",
      text: "The hub records its permission for each write. Then the branch and a draft pull request appear on GitHub.",
    },
    {
      id: "repaired",
      title: "Review comments get their answers",
      text: "The hub starts a repair round for the open comments and the failed checks. The pull request gets a corrected commit and a reply to each comment.",
    },
    {
      id: "merged",
      title: "A person merges",
      text: "GitHub keeps the merge commit. The hub reads that the pull request was merged.",
    },
    {
      id: "settled",
      title: "The issue is settled",
      text: "An agent checks what the issue still asks for. The publisher comments on it, and closes it when nothing is left.",
    },
  ],
  fleet: [
    {
      id: "ready",
      title: "The hub sees which work is ready",
      text: "It reads the issues and the pull requests. An issue is ready when it carries the label your team chose, no open issue blocks it and nobody has put it on hold.",
    },
    {
      id: "handed-out",
      title: "Machines with room take it",
      text: "Each machine says how many agents it can run. It claims an issue for five minutes and renews the claim every minute while its agent works. Two machines never work on the same issue.",
    },
    {
      id: "asks",
      title: "A question waits for you, and other work goes on",
      text: "An agent that needs a decision sends you its question and ends. Its place is free for the next issue. When you have answered, an agent goes on with your answer. Agents ask only if your team allows it.",
    },
    {
      id: "gone",
      title: "A machine disappears",
      text: "Machine B no longer renews its claim. The claim runs out, and about a minute later the hub takes the issue back.",
    },
    {
      id: "taken-over",
      title: "Another machine takes over",
      text: "Machine A gets the issue and starts on it. If machine B comes back with a late result, the hub notes it and does not let it publish. If machine A disappears too, a person decides what happens to the issue.",
    },
  ],
  fresh: [
    {
      id: "commit-a",
      title: "Commit A is ready",
      text: "The review and the required checks have passed. The hub calls the pull request ready, for commit A only.",
    },
    {
      id: "asked",
      title: "A person asks for the merge",
      text: "The request names commit A. The publisher checks it once more before it sends anything.",
    },
    {
      id: "commit-b",
      title: "Someone pushes commit B",
      text: "The review of commit A says nothing about commit B, so the pull request is no longer ready. The request to merge ends, and stays ended even if commit B is taken back.",
    },
    {
      id: "read-again",
      title: "Commit B is reviewed and checked",
      text: "The hub reads the new results and calls the pull request ready again.",
    },
    {
      id: "merged-b",
      title: "A new request merges commit B",
      text: "A person asks again. The publisher tells GitHub which commit it means, so GitHub refuses the merge if the branch has moved.",
    },
  ],
} as const satisfies Record<string, readonly Step[]>;

/** What happens when a part is out of reach. A machine that is gone is the
    fleet figure's subject. */
export const LOST_CONTACT = [
  {
    when: "A machine cannot reach the hub",
    outcome:
      "It starts nothing new and sends nothing. A running agent stops shortly before its claim ends. A finished result waits on the machine until the hub answers.",
  },
  {
    when: "Every machine is off",
    outcome:
      "The dashboard shows the work and takes your answers. New work waits for a machine.",
  },
  {
    when: "GitHub's answer to a write is lost",
    outcome:
      "The publisher looks at GitHub before it sends anything a second time. When that settles nothing, a person decides.",
  },
  {
    when: "The hub's database is lost",
    outcome:
      "An administrator restores it from the log. No work starts until the restore is checked. If the log was on the same disk and has no copy, it is lost with it.",
  },
] as const;

/** What proves each figure, and LOST_CONTACT (`outages`). */
export const EVIDENCE = {
  parts: [
    {
      says: "Jig runs in your session, or with a hub",
      file: "docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md",
      holds: "Two steps: in your session, and with a hub (v1.17)",
    },
    {
      says: "In your session, records stay on the machine, in the checkout and on the pull request",
      file: "docs/adr/ADR-0013-records-not-a-daemon.md",
      holds: "media: the machine, the working tree, and the forge and tracker",
    },
    {
      says: "Your session runs with your own credentials and no hub",
      file: "packages/harness/src/local/run.ts",
      holds: "with the person's own credentials and no hub",
    },
    {
      says: "Your session publishes only where no hub manages the repository",
      file: "tools/packages/harness/publication.test.ts",
      holds:
        "is sent while the target is unmanaged, and refused once it is managed",
    },
    {
      says: "The publisher, not the worker, holds the write credential",
      file: "docs/architecture/hub.md",
      holds: "The dispatcher publisher keeps the automation credentials",
    },
  ],
  journey: [
    {
      says: "The whole journey of an issue, against stand-ins for the tracker and GitHub",
      file: "tools/packages/hub-linear-e2e.test.ts",
      holds:
        "works a Linear issue end to end: pickup brief, claim, Hub re-poll, draft PR with key in title & commit, merge, settlement with PR link, and cross-org/team/repo refusal",
    },
    {
      says: "The worker's frozen copy, without the write key",
      file: "tools/packages/hub-linear-e2e-attempt.test.ts",
      holds:
        "drives real hostAttempts -> claim -> frozen snapshot -> stub harness -> worker prompt, and invalidates on human reassignment",
    },
    {
      says: "A launch, a push and a pull request, each with its own permission",
      file: "tools/packages/hub-effects.test.ts",
      holds:
        "one attempt launches, pushes and opens its pull request, each once",
    },
    {
      says: "A repair round writes only to what it was offered for",
      file: "tools/packages/hub-rounds.test.ts",
      holds: "a round writes only to what it was offered for, and once",
    },
  ],
  fleet: [
    {
      says: "Two machines claim one round, and one gets it",
      file: "tools/packages/hub-rounds.test.ts",
      holds:
        "a round that its host lets expire goes to another host, and only that one can claim it",
    },
    {
      says: "One offer has one winner",
      file: "tools/packages/hub-lease.test.ts",
      holds:
        "one offer has one winner, and a lost reply gets the first answer again",
    },
    {
      says: "A lost machine's issue goes to the other one, once",
      file: "tools/packages/hub-several-hosts.test.ts",
      holds:
        "a host killed mid-attempt loses its issue once, to the other host",
    },
    {
      says: "A late result is kept and changes nothing",
      file: "tools/design/hub-storage-result.test.ts",
      holds: "a late result of a closed attempt is kept and changes nothing",
    },
    {
      says: "An expired attempt cannot publish",
      file: "tools/design/hub-storage-result.test.ts",
      holds:
        "a proposal of a stopped or expired attempt is kept but cannot be published",
    },
    {
      says: "The proof, in a model of the hub, that one attempt at most holds the work",
      file: "formal/JigFormal/HubAdmission/Model.lean",
      holds: "theorem reachable_one_holder",
    },
  ],
  fresh: [
    {
      says: "Another commit ends a merge request for good",
      file: "tools/packages/hub-merge-publisher.test.ts",
      holds: "ends a wish for good, also once it is undone",
    },
    {
      says: "The dashboard refuses a merge of a commit it did not show",
      file: "tools/packages/hub-open-view-writes.test.ts",
      holds: "a merge refuses the head, base, hold and right it was not shown",
    },
    {
      says: "News about a commit withholds the evidence until it is read again",
      file: "tools/packages/hub-merge-wishes.test.ts",
      holds:
        "a delivery withholds the file evidence until the same comparison is read again",
    },
    {
      says: "A repair offered for old findings ends when they change",
      file: "tools/packages/hub-rounds.test.ts",
      holds: "an offered round ends when what it answers changes",
    },
    {
      says: "The merge names the commit it was approved for",
      file: "packages/dispatcher/src/publisher/merge-github.ts",
      holds: "sha: target.headSha,",
    },
  ],
  outages: [
    {
      says: "A hub that cannot be reached permits nothing",
      file: "tools/packages/hub-effects.test.ts",
      holds: "a Hub that cannot be reached uses up no try",
    },
    {
      says: "Finished work is taken after an outage",
      file: "tools/packages/hub-several-hosts.test.ts",
      holds:
        "a result that waited out the Hub's absence is taken before its attempt can lapse",
    },
    {
      says: "A write whose answer was lost is settled by a later look",
      file: "tools/packages/hub-effects-recovery.test.ts",
      holds:
        "whose answer was lost is settled by a later look, after it escalated",
    },
    {
      says: "A lost machine's issue is offered again by itself only once",
      file: "tools/design/hub-storage-lapse.test.ts",
      holds: "a work's try is given back after its first lapse only",
    },
    {
      says: "A reported result waits for the machine that has it",
      file: "tools/design/hub-storage-lapse.test.ts",
      holds: "an attempt that proposed waits for its own host however long",
    },
    {
      says: "A lost database is rebuilt from the log",
      file: "tools/packages/hub-restore.test.ts",
      holds: "a lost database is rebuilt from the recovery log",
    },
  ],
} as const satisfies Record<string, readonly Evidence[]>;

/** The figures in the evidence page's order, each with its heading there. */
export const EVIDENCE_OF: readonly {
  key: keyof typeof EVIDENCE;
  title: string;
}[] = [
  { key: "parts", title: "What runs in your session and with a hub" },
  { key: "journey", title: "What an issue leaves behind on its way" },
  { key: "fresh", title: "A new commit needs a new review" },
  { key: "fleet", title: "Which machine works on what" },
  { key: "outages", title: "When a part is out of reach" },
];
