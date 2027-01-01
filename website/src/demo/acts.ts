// What a person may ask the demo's hub for. Each act checks what the real hub
// checks and refuses with the same code, or changes the team.
import type { ErrorCode } from "@jig/protocol/contract";
import type {
  Mutation,
  ViewerCalls,
} from "../../../packages/app/src/protocol.ts";
import { approvalOccurrence, mergeControl } from "./rows.ts";
import { answer, approve } from "./story.ts";
import {
  hex,
  type Hold,
  type Issue,
  isRunning,
  type Item,
  mayStart,
  type Pull,
  type Request,
  type Team,
  touch,
  viewer,
  workIdOf,
} from "./team.ts";

export class Refusal extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, reason: string) {
    super(reason);
    this.code = code;
  }
}

export type Payload<K extends keyof ViewerCalls> =
  ViewerCalls[K]["request"] extends { payload: infer P } ? P : undefined;

/** Accounts, access tokens and devices belong to a real hub. */
const noAccount = (): never => {
  throw new Refusal(
    "effect-forbidden",
    "This is a demo with sample data. It has no accounts or devices.",
  );
};

/** Reads that the page signs like a change. They change nothing. */
export type SignedRead =
  | "decision.list"
  | "task.list"
  | "topic.list"
  | "topic.page"
  | "topic.question";
export type Change = Exclude<Mutation, SignedRead>;

/** No agent of the invented team has opened a topic. */
const noTopic = (): never => {
  throw new Refusal("not-found", "The demo has no topics.");
};

/** Every write of the invented team got its answer, so none waits here. */
const noUnknownWrite = (): never => {
  throw new Refusal("not-found", "No write waits for an answer.");
};

/** The page then has the menu of each list, as with a hub without this call. */
const noChoice = (): never => {
  throw new Refusal("not-found", "The demo keeps no choice of repositories.");
};

export function find(team: Team, workId: string): Item {
  const item = team.items.find((candidate) => workIdOf(candidate) === workId);
  if (!item) throw new Refusal("not-found", "No such work.");
  return item;
}

function issueOf(team: Team, workId: string): Issue {
  const item = find(team, workId);
  if (item.kind !== "issue") throw new Refusal("not-found", "No such issue.");
  return item;
}

export function pullOf(team: Team, workId: string): Pull {
  const item = find(team, workId);
  if (item.kind !== "pull")
    throw new Refusal("not-found", "No such pull request.");
  return item;
}

function current(item: Item, revision: number) {
  if (item.revision !== revision)
    throw new Refusal("stale-revision", "The work changed meanwhile.");
}

/** Records what was asked and returns the request's ID. */
type Act<K extends Change> = (
  team: Team,
  payload: Payload<K>,
  now: number,
) => string;

const newId = (team: Team, kind: string) =>
  `${kind}:${hex(team.requests.size * 17 + kind.length + 5, 32)}`;

function record(
  team: Team,
  target: Item,
  verb: Request["verb"],
  now: number,
  requestId = newId(team, verb.slice(5)),
): string {
  team.requests.set(requestId, { requestId, verb, target, recordedAtMs: now });
  return requestId;
}

function control(
  team: Team,
  item: Item,
  kind: Hold["kind"],
  now: number,
  untilAtMs?: number,
): string {
  const requestId = newId(team, kind);
  item.holds = [
    ...item.holds,
    {
      holdId: requestId,
      kind,
      placedBy: "viewer",
      placedAtMs: now,
      ...(untilAtMs === undefined ? {} : { untilAtMs }),
    },
  ];
  delete item.askedFor;
  touch(item, now);
  return record(
    team,
    item,
    kind === "stop" ? "work.stop" : "work.hold",
    now,
    requestId,
  );
}

function release(
  team: Team,
  { workId, holdId, expectedEvidenceRevision }: Payload<"work.release">,
  now: number,
): string {
  const item = find(team, workId);
  current(item, expectedEvidenceRevision);
  const lifted = item.holds.filter(
    (hold) => holdId === undefined || hold.holdId === holdId,
  );
  if (!lifted.length) throw new Refusal("not-found", "No such hold.");
  if (
    item.kind === "issue" &&
    lifted.some(({ placedBy }) => placedBy === "hub")
  )
    delete item.question;
  item.holds = item.holds.filter((hold) => !lifted.includes(hold));
  touch(item, now);
  return record(team, item, "work.release", now);
}

function wish(team: Team, payload: Payload<"merge.wish">, now: number): string {
  const pull = pullOf(team, payload.workId);
  const { button, whenReady, unavailable } = mergeControl(pull);
  if (unavailable === "held")
    throw new Refusal("work-stopped", "A hold or stop is in force.");
  if (unavailable) throw new Refusal("effect-forbidden", "It is closed.");
  current(pull, payload.expectedEvidenceRevision);
  if (payload.expectedHeadSha !== pull.headSha)
    throw new Refusal("stale-revision", "The head moved.");
  if (payload.mode === "merge" ? button !== "merge" : whenReady !== "off")
    throw new Refusal("stale-revision", "It cannot be merged now.");
  const requestId = `merge:${hex(team.wishes * 19 + pull.number, 32)}`;
  pull.wish = {
    requestId,
    mode: payload.mode === "when-ready" ? "when-ready" : "merge",
    askedBy: viewer,
    askedAtMs: now,
    stage: "waiting",
  };
  pull.changedAtMs = now;
  team.wishes += 1;
  return requestId;
}

/** Every change the app can ask for has its act here, or this does not
 * compile. */
export const acts: { readonly [K in Change]: Act<K> } = {
  "work.answer"(team, payload, now) {
    const issue = issueOf(team, payload.workId);
    const { question } = issue;
    if (
      !question ||
      question.id !== payload.expectedOccurrenceId ||
      question.digest !== payload.questionDigest
    )
      throw new Refusal("already-consumed", "This question was answered.");
    answer(issue, now);
    return newId(team, "answer");
  },
  "work.dispatch"(team, payload, now) {
    const issue = issueOf(team, payload.workId);
    current(issue, payload.expectedEvidenceRevision);
    if (!mayStart(issue, team))
      throw new Refusal("work-stopped", "It cannot start now.");
    issue.askedFor = true;
    touch(issue, now);
    return newId(team, "dispatch");
  },
  "work.publication.decide"(team, payload, now) {
    const issue = issueOf(team, payload.workId);
    const { attempt } = issue;
    if (
      !attempt?.approval ||
      attempt.number !== payload.attempt ||
      (payload.expectedOccurrenceId !== undefined &&
        payload.expectedOccurrenceId !== approvalOccurrence(attempt))
    )
      throw new Refusal("stale-revision", "This result changed.");
    if (issue.holds.length)
      throw new Refusal("work-stopped", "A hold or stop is in force.");
    if (payload.action === "approve") approve(issue, viewer, now);
    else {
      delete attempt.approval.approvedBy;
      touch(issue, now);
    }
    return newId(team, "publish");
  },
  "work.hold"(team, payload, now) {
    const item = find(team, payload.workId);
    current(item, payload.expectedEvidenceRevision);
    return control(team, item, "hold", now, payload.holdUntilAtMs);
  },
  "work.stop"(team, payload, now) {
    const item = find(team, payload.workId);
    if (
      payload.attempt !== undefined &&
      payload.attempt !== item.attempt?.number
    )
      throw new Refusal("stale-revision", "Another attempt has started.");
    return control(team, item, "stop", now);
  },
  "work.release": release,
  "work.retry"(team, payload, now) {
    const item = find(team, payload.workId);
    if (item.holds.length)
      throw new Refusal("work-stopped", "A hold or stop is in force.");
    if (isRunning(item) || item.kind === "pull" || !mayStart(item, team))
      throw new Refusal("budget-exhausted", "No further attempt now.");
    item.askedFor = true;
    touch(item, now);
    return record(team, item, "work.retry", now);
  },
  "merge.wish": wish,
  "merge.withdraw"(team, payload, now) {
    const pull = pullOf(team, payload.workId);
    if (pull.wish?.requestId !== payload.requestId)
      throw new Refusal("not-found", "No such request.");
    if (pull.wish.stage !== "waiting")
      throw new Refusal("already-consumed", "The merge has started.");
    pull.wish.stage = "ended";
    pull.changedAtMs = now;
    return payload.requestId;
  },
  "decision.answer": noTopic,
  "decision.tell": noTopic,
  "decision.later": noTopic,
  "task.done": noTopic,
  "task.tell": noTopic,
  "topic.archive": noTopic,
  "write.check": noUnknownWrite,
  "write.settle": noUnknownWrite,
  "viewer.token.issue": noAccount,
  "viewer.token.revoke": noAccount,
  "push.subscribe": noAccount,
  "push.unsubscribe": noAccount,
  "working-set": noChoice,
};
