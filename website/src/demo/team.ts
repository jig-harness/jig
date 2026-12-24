// The invented team of the dashboard demo, as facts: what it works on and how
// far each piece is. rows.ts says how the hub shows them, hub.ts changes them
// when a person acts, and story.ts as time passes. Nobody and nothing here
// exists.
import type { ViewerDecision } from "@jig/protocol/contract";
import { changes, type FileChange } from "./changes.ts";

export const MINUTE = 60_000;

export interface Repo {
  readonly slug: string;
  readonly id: string;
}
export const booking: Repo = { slug: "bramblequay/slotboard", id: "916820443" };
export const access: Repo = { slug: "bramblequay/passdesk", id: "916820447" };
export const mail: Repo = { slug: "bramblequay/bellpost", id: "916820449" };
export const repos = [booking, access, mail];

/** Who looks at the demo. */
export const viewer = "mira-sedgefall";
const owen = "owen-burrwick";
const tavi = "tavi-rillmere";

export const pickupLabel = "ready-to-build";

/** Work a visitor is asked to try. The team leaves it to them. */
export const forVisitor: ReadonlySet<number> = new Set([681, 748, 763]);

/** Results for this repository wait for a person before they are published. */
export const needsApproval = ({ id }: Repo): boolean => id === mail.id;

export interface Machine {
  readonly id: string;
  readonly name: string;
  readonly slots: number;
  readonly account: string;
  readonly repos: readonly Repo[];
}
export const machines: readonly Machine[] = [
  {
    id: "d8".repeat(16),
    name: "spindle-east",
    slots: 2,
    account: "loom-day",
    repos: [booking, access],
  },
  {
    id: "e9".repeat(16),
    name: "spindle-west",
    slots: 2,
    account: "loom-review",
    repos: [mail, access],
  },
];

export interface Hold {
  readonly holdId: string;
  readonly kind: "hold" | "stop";
  readonly placedBy: "hub" | "viewer";
  readonly placedAtMs: number;
  readonly untilAtMs?: number;
}

type Framing = ViewerDecision["framing"];
export interface Question {
  readonly id: string;
  readonly askedAtMs: number;
  readonly digest: string;
  readonly framingDigest: string;
  readonly framing: Framing;
}

/** One session of an agent on a machine. */
export interface Attempt {
  readonly number: number;
  readonly machineId: string;
  readonly account: string;
  readonly startedAtMs: number;
  endedAtMs?: number;
  /** How it ended, once it has. */
  end?: "asked" | "opened" | "stopped" | "done";
  /** Its result waits until a person says that it may be published. */
  approval?: Approval;
}

export interface Approval {
  readonly id: string;
  readonly askedAtMs: number;
  approvedBy?: string;
  approvedAtMs?: number;
}

interface Work {
  readonly repo: Repo;
  readonly number: number;
  readonly title: string;
  readonly priority: number;
  /** Rises with each change, as the hub's evidence does. */
  revision: number;
  changedAtMs: number;
  holds: Hold[];
  attempt?: Attempt;
  /** A person asked for it to start, ahead of the queue. */
  askedFor?: boolean;
}

export interface Issue extends Work {
  readonly kind: "issue";
  readonly assignee?: string;
  readonly epic?: number;
  readonly blockedBy?: number;
  /** What its running attempt comes to. */
  outcome?: "ask" | "open";
  question?: Question;
  opened?: Pull;
}

export interface Round {
  readonly number: number;
  readonly headSha: string;
  readonly startedAtMs: number;
  endedAtMs?: number;
  comments: number;
  failures: number;
}

export interface Wish {
  readonly requestId: string;
  readonly mode: "merge" | "when-ready";
  readonly askedBy: string;
  readonly askedAtMs: number;
  stage: "waiting" | "sending" | "verifying" | "merged" | "ended";
}

export interface Pull extends Work {
  readonly kind: "pull";
  readonly author: string;
  readonly files: readonly FileChange[];
  readonly checkNames: readonly string[];
  readonly issue?: Issue;
  headSha: string;
  baseSha: string;
  draft: boolean;
  checks: "running" | "passed" | "failed";
  reviewed: boolean;
  openThreads: number;
  /** What the next review finds. */
  finds: number;
  rounds: Round[];
  repairs: number;
  wish?: Wish;
  mergedAs?: string;
  followup?: "due" | "working" | "done";
}

export type Item = Issue | Pull;

export interface Team {
  readonly startedAtMs: number;
  items: Item[];
  /** What the hub was asked for, by request ID. */
  readonly requests: Map<string, Request>;
  nextPull: number;
  /** Merges that the visitor asked for. */
  wishes: number;
  /** Merges since the demo began, for the numbers on Health. */
  merges: number;
  /** Which work moves first, so that a visit starts with varied events. */
  opening: number[];
}

export interface Request {
  readonly requestId: string;
  readonly verb: "work.hold" | "work.release" | "work.stop" | "work.retry";
  readonly target: Item;
  readonly recordedAtMs: number;
}

/** Say that a fact about the item changed, as new evidence does at the hub. */
export function touch(item: Item, now: number): void {
  item.revision += 1;
  item.changedAtMs = now;
}

const HEX = "0123456789abcdef";
/** A made-up ID of `length` hex digits that is the same for the same seed. */
export function hex(seed: number, length: number): string {
  let state = (seed * 2_654_435_761 + 1) >>> 0;
  let text = "";
  while (text.length < length) {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 1) >>> 0;
    text += HEX[(state >>> 7) & 15];
  }
  return text;
}

export function workIdOf(item: Pick<Item, "kind" | "repo" | "number">): string {
  return `${item.kind}:github.com:${item.repo.id}:${item.number}`;
}

const offerExpiry: Framing = {
  schema: "parked-decision/v1",
  class: "product-decision",
  call: {
    id: "Offer",
    question: "How long should someone have to claim a free spot?",
    options: [
      {
        id: "A",
        name: "Until the next evening",
        summary: "Give people time to check their plans.",
        pay: ["The spot stays reserved longer."],
      },
      {
        id: "B",
        name: "Four hours",
        summary: "Offer the spot to someone else sooner.",
        pay: ["Some people may miss the offer."],
      },
    ],
    recommended: "A",
    why: "People often read workshop mail after work.",
  },
  steps: [],
  alreadyDone:
    "The waiting list can reserve a freed spot and notify the first person.",
};

/** What the agent on the news issue asks once it gets that far. */
export const newsPause: Framing = {
  schema: "parked-decision/v1",
  class: "product-decision",
  call: {
    id: "Pause",
    question: "Should a pause also stop reminders for booked workshops?",
    options: [
      {
        id: "A",
        name: "Only the news",
        summary: "Reminders still arrive for what someone has booked.",
        pay: ["Someone who wanted silence still gets some mail."],
      },
      {
        id: "B",
        name: "News and reminders",
        summary: "A pause stops all mail.",
        pay: ["People may forget a workshop they booked."],
      },
    ],
    recommended: "A",
    why: "The issue only mentions news, and a missed workshop costs a place.",
  },
  steps: [],
  alreadyDone: "The settings page can store a pause and its end.",
};

export function questionFor(
  issue: Issue,
  framing: Framing,
  askedAtMs: number,
): Question {
  const seed = issue.number * 10 + (issue.attempt?.number ?? 0);
  return {
    id: `question:${hex(seed, 32)}`,
    askedAtMs,
    digest: `sha256:${hex(seed + 1, 64)}`,
    framingDigest: hex(seed + 2, 12),
    framing,
  };
}

/** The hold the hub puts on work whose agent asked a person. */
export const questionHold = ({ id, askedAtMs }: Question): Hold => ({
  holdId: id,
  kind: "hold",
  placedBy: "hub",
  placedAtMs: askedAtMs,
});

export function newPull(
  from: Pick<Pull, "repo" | "number" | "title" | "priority" | "author"> &
    Partial<Pull>,
  startedAtMs: number,
): Pull {
  const headSha = from.headSha ?? hex(from.number, 40);
  return {
    kind: "pull",
    files: changes[from.issue?.number ?? from.number] ?? [],
    checkNames: ["Unit tests", "Types and formatting"],
    headSha,
    baseSha: hex(from.repo.id.length + from.number * 3, 40),
    revision: 12,
    changedAtMs: startedAtMs,
    holds: [],
    draft: false,
    checks: "running",
    reviewed: false,
    openThreads: 0,
    finds: 0,
    repairs: 0,
    rounds: [{ number: 1, headSha, startedAtMs, comments: 0, failures: 0 }],
    ...from,
  };
}

/** The team as every visit finds it. */
export function newTeam(now: number): Team {
  const ago = (minutes: number) => now - minutes * MINUTE;
  const issue = (
    repo: Repo,
    number: number,
    title: string,
    priority: number,
    changed: number,
    fields: Partial<Issue> = {},
  ): Issue => ({
    kind: "issue",
    repo,
    number,
    title,
    priority,
    revision: 12,
    changedAtMs: ago(changed),
    holds: [],
    ...fields,
  });
  const attempt = (
    machine: number,
    number: number,
    minutes: number,
  ): Attempt => {
    const { id = "", account = "" } = machines[machine] ?? {};
    return {
      number,
      machineId: id,
      account,
      startedAtMs: ago(minutes),
    };
  };

  const asked = issue(
    booking,
    681,
    "Offer a spot from the waiting list",
    2,
    23,
    {
      assignee: viewer,
      epic: 640,
      attempt: { ...attempt(0, 2, 51), end: "asked", endedAtMs: ago(23) },
    },
  );
  asked.question = questionFor(asked, offerExpiry, ago(23));
  asked.holds = [questionHold(asked.question)];

  const waiting = issue(
    mail,
    748,
    "Group reminders for shared bookings",
    3,
    5,
    {
      assignee: viewer,
      attempt: attempt(1, 1, 43),
    },
  );
  if (waiting.attempt)
    waiting.attempt.approval = { id: hex(748, 32), askedAtMs: ago(5) };

  const repair = newPull(
    {
      repo: access,
      number: 894,
      title: "Keep a pass valid across midnight",
      priority: 2,
      author: owen,
      checks: "failed",
      reviewed: true,
      repairs: 1,
      attempt: attempt(0, 1, 6),
      changedAtMs: ago(6),
    },
    ago(38),
  );
  for (const round of repair.rounds) round.failures = 1;

  return {
    startedAtMs: now,
    requests: new Map(),
    nextPull: 921,
    wishes: 0,
    merges: 0,
    opening: [769, 908, 894, 694, 754],
    items: [
      issue(booking, 640, "Fill the spots that people give back", 2, 190),
      issue(booking, 694, "Show places left on the workshop list", 2, 27, {
        assignee: viewer,
        epic: 640,
        attempt: attempt(0, 1, 27),
      }),
      asked,
      issue(mail, 754, "Let people pause workshop news", 3, 12, {
        assignee: owen,
        attempt: attempt(1, 1, 12),
        outcome: "ask",
      }),
      waiting,
      newPull(
        {
          repo: mail,
          number: 763,
          title: "Put the room name in reminders",
          priority: 2,
          author: tavi,
          checks: "passed",
          reviewed: true,
          checkNames: ["Reminder rendering", "Message delivery"],
          changedAtMs: ago(4),
        },
        ago(34),
      ),
      repair,
      newPull(
        {
          repo: booking,
          number: 735,
          title: "Archive unused booking templates",
          priority: 3,
          author: viewer,
          checks: "passed",
          reviewed: true,
          holds: [
            {
              holdId: `hold:${hex(735, 32)}`,
              kind: "hold",
              placedBy: "viewer",
              placedAtMs: ago(42),
            },
          ],
          changedAtMs: ago(42),
        },
        ago(95),
      ),
      newPull(
        {
          repo: mail,
          number: 769,
          title: "Preview a reminder before sending",
          priority: 3,
          author: tavi,
          finds: 1,
          changedAtMs: ago(3),
        },
        ago(3),
      ),
      newPull(
        {
          repo: access,
          number: 908,
          title: "Save the check-in desk choice",
          priority: 4,
          author: owen,
          checks: "passed",
          changedAtMs: ago(8),
        },
        ago(14),
      ),
      issue(booking, 710, "Keep consecutive slots together", 2, 37, {
        epic: 640,
      }),
      issue(mail, 772, "Send one receipt for a group booking", 3, 61),
      issue(access, 879, "Add a large-print check-in sheet", 3, 69, {
        assignee: owen,
      }),
      issue(access, 883, "Translate the check-in sheet", 3, 57, {
        blockedBy: 879,
      }),
      issue(booking, 702, "Show next month's holiday hours", 4, 74),
      issue(mail, 757, "Update the reminder footer", 4, 101),
    ],
  };
}

export const isRunning = ({ attempt }: Item): boolean =>
  attempt !== undefined && attempt.endedAtMs === undefined;

/** Closed work has left the lists. An epic is a heading, not work to start. */
export const isEpic = (item: Item, team: Team): boolean =>
  team.items.some(
    (other) => other.kind === "issue" && other.epic === item.number,
  );

/** An issue that waits in the queue: nothing has worked on it, or it was
 * released and may start again. */
export function mayStart(item: Item, team: Team): item is Issue {
  if (item.kind !== "issue" || item.opened || isRunning(item)) return false;
  if (item.holds.length || isEpic(item, team)) return false;
  return !team.items.some(({ kind, number }) => {
    return kind === "issue" && number === item.blockedBy;
  });
}

/** A pull request whose failed check or review comments an agent can repair. */
export const needsRepair = (item: Pull): boolean =>
  !item.mergedAs &&
  !isRunning(item) &&
  !item.holds.length &&
  (item.checks === "failed" || item.openThreads > 0);

export const busyOn = (team: Team, machine: Machine): Item[] =>
  team.items.filter(
    (item) => isRunning(item) && item.attempt?.machineId === machine.id,
  );

export const freeMachine = (team: Team, repo: Repo): Machine | undefined =>
  machines.find(
    (machine) =>
      machine.repos.includes(repo) &&
      busyOn(team, machine).length < machine.slots,
  );

export function isReady(pull: Pull): boolean {
  return (
    !pull.mergedAs &&
    !pull.draft &&
    pull.checks === "passed" &&
    pull.reviewed &&
    pull.openThreads === 0 &&
    pull.holds.length === 0 &&
    !isRunning(pull)
  );
}
