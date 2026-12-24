// What happens in the demo as time passes. Each step changes one thing, as a
// real hub would hear of it: a check ends, a review arrives, an agent finishes
// and the next one starts. What a visitor asked for goes first.
import {
  freeMachine,
  forVisitor,
  hex,
  type Hold,
  type Issue,
  isReady,
  isRunning,
  type Item,
  type Machine,
  machines,
  mayStart,
  MINUTE,
  needsApproval,
  needsRepair,
  newPull,
  newsPause,
  type Pull,
  questionFor,
  questionHold,
  type Team,
  touch,
} from "./team.ts";

type Step = () => void;

/** A colleague acts on what nobody else has taken up for this long. */
const COLLEAGUE_MS = 1.5 * MINUTE;
const MAX_ROUNDS = 5;
const colleague = "tavi-rillmere";

function begin(item: Item, machine: Machine, number: number, now: number) {
  item.attempt = {
    number,
    machineId: machine.id,
    account: machine.account,
    startedAtMs: now,
  };
  delete item.askedFor;
  touch(item, now);
}

function end(
  item: Item,
  how: "asked" | "opened" | "stopped" | "done",
  now: number,
) {
  if (item.attempt) {
    item.attempt.endedAtMs = now;
    item.attempt.end = how;
  }
  touch(item, now);
}

function publish(issue: Issue, team: Team, now: number) {
  end(issue, "opened", now);
  const pull = newPull(
    {
      repo: issue.repo,
      number: team.nextPull,
      title: issue.title,
      priority: issue.priority,
      author: "bramblequay-jig",
      issue,
      draft: true,
      // One in three gets a comment from its reviewer first.
      finds: issue.number % 3 === 1 ? 1 : 0,
    },
    now,
  );
  team.nextPull += 3;
  issue.opened = pull;
  team.items.push(pull);
}

/** The running attempt of an issue comes to its end. */
function finish(issue: Issue, team: Team, now: number) {
  if (issue.outcome === "ask") {
    end(issue, "asked", now);
    issue.outcome = "open";
    issue.question = questionFor(issue, newsPause, now);
    issue.holds.push(questionHold(issue.question));
  } else if (needsApproval(issue.repo) && issue.attempt) {
    issue.attempt.approval = {
      id: hex(issue.number * 7 + issue.attempt.number, 32),
      askedAtMs: now,
    };
    touch(issue, now);
  } else publish(issue, team, now);
}

/** A repair round pushes a new commit, and its checks start. */
function pushed(pull: Pull, now: number) {
  end(pull, "done", now);
  const last = pull.rounds.at(-1);
  if (last) last.endedAtMs = now;
  pull.headSha = hex(pull.number * 100 + pull.rounds.length, 40);
  pull.checks = "running";
  pull.reviewed = false;
  pull.openThreads = 0;
  pull.rounds.push({
    number: pull.rounds.length + 1,
    headSha: pull.headSha,
    startedAtMs: now,
    comments: 0,
    failures: 0,
  });
}

function merged(pull: Pull, team: Team, now: number) {
  pull.mergedAs = hex(pull.number * 31, 40);
  pull.followup = "due";
  if (pull.wish) pull.wish.stage = "merged";
  const last = pull.rounds.at(-1);
  if (last) last.endedAtMs = now;
  team.merges += 1;
  touch(pull, now);
  // The hub drops an issue that its tracker closed.
  team.items = team.items.filter((item) => item !== pull.issue);
}

function advanceWish(pull: Pull, team: Team, now: number): Step | undefined {
  const { wish } = pull;
  if (!wish || wish.stage === "merged" || wish.stage === "ended")
    return undefined;
  if (wish.stage === "waiting")
    return isReady(pull)
      ? () => {
          wish.stage = "sending";
          pull.changedAtMs = now;
        }
      : undefined;
  if (wish.stage === "sending")
    return () => {
      wish.stage = "verifying";
      pull.changedAtMs = now;
    };
  return () => merged(pull, team, now);
}

/** Free a slot for work that a person asked to start: the attempt that has run
 * longest on a machine for that repository comes to its end. */
function makeRoom(issue: Issue, team: Team, now: number): Step | undefined {
  const serving = machines
    .filter(({ repos }) => repos.includes(issue.repo))
    .map(({ id }) => id);
  const [oldest] = team.items
    .filter(
      (item) =>
        isRunning(item) &&
        !item.attempt?.approval &&
        serving.includes(item.attempt?.machineId ?? ""),
    )
    .sort(
      (a, b) => (a.attempt?.startedAtMs ?? 0) - (b.attempt?.startedAtMs ?? 0),
    );
  return oldest && (() => finishAny(oldest, team, now));
}

function finishAny(item: Item, team: Team, now: number) {
  if (item.kind === "issue") finish(item, team, now);
  else if (item.mergedAs) {
    end(item, "done", now);
    item.followup = "done";
  } else pushed(item, now);
}

const lapsed =
  (now: number) =>
  ({ untilAtMs }: Hold) =>
    untilAtMs !== undefined && untilAtMs <= now;

/** An approved result is published, and work a person asked for starts. */
function askedStep(issue: Issue, team: Team, now: number): Step | undefined {
  if (issue.attempt?.approval?.approvedBy && isRunning(issue))
    return () => publish(issue, team, now);
  if (!issue.askedFor || !mayStart(issue, team)) return undefined;
  const machine = freeMachine(team, issue.repo);
  return machine
    ? () => begin(issue, machine, (issue.attempt?.number ?? 0) + 1, now)
    : makeRoom(issue, team, now);
}

function consequenceFor(item: Item, team: Team, now: number): Step | undefined {
  if (item.holds.some(lapsed(now)))
    return () => {
      item.holds = item.holds.filter((hold) => !lapsed(now)(hold));
      touch(item, now);
    };
  if (isRunning(item) && item.holds.length)
    return () => {
      end(item, "stopped", now);
      if (item.kind === "pull" && item.mergedAs) item.followup = "due";
    };
  return item.kind === "pull"
    ? advanceWish(item, team, now)
    : askedStep(item, team, now);
}

/** What follows from something a person asked for. */
export function consequence(team: Team, now: number): Step | undefined {
  for (const item of team.items) {
    const step = consequenceFor(item, team, now);
    if (step) return step;
  }
  return undefined;
}

function reviewStep(pull: Pull, now: number): Step | undefined {
  const last = pull.rounds.at(-1);
  if (pull.checks === "running")
    return () => {
      pull.checks = "passed";
      pull.draft = false;
      touch(pull, now);
    };
  if (pull.checks === "passed" && !pull.reviewed)
    return () => {
      pull.reviewed = true;
      pull.openThreads = pull.finds;
      if (last) last.comments = pull.finds;
      pull.finds = 0;
      touch(pull, now);
    };
  return undefined;
}

function pullStep(pull: Pull, team: Team, now: number): Step | undefined {
  if (isRunning(pull)) return () => finishAny(pull, team, now);
  const machine = freeMachine(team, pull.repo);
  if (pull.mergedAs) {
    if (pull.followup === "done")
      return () => {
        team.items = team.items.filter((item) => item !== pull);
      };
    if (!machine || pull.holds.length) return undefined;
    return () => {
      pull.followup = "working";
      begin(pull, machine, pull.repairs + 1, now);
    };
  }
  if (pull.holds.length) return undefined;
  if (needsRepair(pull)) {
    if (!machine || pull.repairs >= MAX_ROUNDS) return undefined;
    return () => {
      pull.repairs += 1;
      begin(pull, machine, pull.repairs, now);
    };
  }
  const waited = now - pull.changedAtMs > COLLEAGUE_MS;
  if (isReady(pull) && !pull.wish && waited && !forVisitor.has(pull.number))
    return () => {
      pull.wish = {
        requestId: `merge:${hex(pull.number * 13, 32)}`,
        mode: "merge",
        askedBy: colleague,
        askedAtMs: now,
        stage: "waiting",
      };
      touch(pull, now);
    };
  return reviewStep(pull, now);
}

export function answer(issue: Issue, now: number): void {
  const { question } = issue;
  if (!question) return;
  issue.holds = issue.holds.filter(({ holdId }) => holdId !== question.id);
  delete issue.question;
  issue.askedFor = true;
  touch(issue, now);
}

export function approve(issue: Issue, by: string, now: number): void {
  const approval = issue.attempt?.approval;
  if (!approval) return;
  approval.approvedBy = by;
  approval.approvedAtMs = now;
  touch(issue, now);
}

function issueStep(issue: Issue, team: Team, now: number): Step | undefined {
  if (issue.opened) return undefined;
  const { attempt, question } = issue;
  const theirs = !forVisitor.has(issue.number);
  const waited = now - issue.changedAtMs > COLLEAGUE_MS;
  if (question) return theirs && waited ? () => answer(issue, now) : undefined;
  if (isRunning(issue)) {
    if (!attempt?.approval) return () => finish(issue, team, now);
    return theirs && waited ? () => approve(issue, colleague, now) : undefined;
  }
  if (!mayStart(issue, team)) return undefined;
  const machine = freeMachine(team, issue.repo);
  return machine
    ? () => begin(issue, machine, (attempt?.number ?? 0) + 1, now)
    : undefined;
}

const stepOf = (item: Item, team: Team, now: number) =>
  item.kind === "pull" ? pullStep(item, team, now) : issueStep(item, team, now);

/** Work that waits for a machine, by priority; all else, by who waited longest. */
const order = (a: Item, b: Item): number => {
  const waiting = (item: Item) =>
    item.kind === "issue" && !item.attempt ? 1 : 0;
  if (waiting(a) !== waiting(b)) return waiting(a) - waiting(b);
  if (waiting(a))
    return a.priority - b.priority || a.changedAtMs - b.changedAtMs;
  return a.changedAtMs - b.changedAtMs;
};

/** The next thing that happens by itself. Work that a visitor has open stays
 * as they read it. */
export function ambient(
  team: Team,
  now: number,
  isRead: (item: Item) => boolean,
): Step | undefined {
  const first = team.opening.shift();
  const planned = team.items.find(({ number }) => number === first);
  const free = team.items.filter((item) => !isRead(item)).sort(order);
  for (const item of planned && !isRead(planned) ? [planned, ...free] : free) {
    const step = stepOf(item, team, now);
    if (step) return step;
  }
  return undefined;
}
