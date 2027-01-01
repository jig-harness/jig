// Scope: what the tests of topics send a Hub over its real listener with a token
// that a person made for an agent: the calls, and the questions in them.
import { strict as assert } from "node:assert";
import {
  type AskedQuestion,
  type AskReceipt,
  DECISION_ASK_PATH,
  TASK_WRITE_PATH,
  TASKS_HEADER,
  type AskedTask,
  type TaskReceipt,
  TOPIC_READ_PATH,
  TOPIC_WAIT_PATH,
  TOPIC_WRITE_PATH,
  type TopicCalls,
  type TopicReceipt,
  type TopicWait,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  type OwnTopics,
  TOPIC_OWN_PATH,
} from "../../packages/protocol/src/topic-own.ts";
import { FRONT_SECRET, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  ask,
  bearer,
  browser,
  frame,
  issue,
  tokens,
} from "./hub-viewer-requests.ts";

export const asBob = {
  "x-jig-front-secret": FRONT_SECRET,
  "x-jig-viewer": "Bob@Example.com",
};

let made = 0;
/** A token that this person makes in their own browser. */
export async function tokenOf(
  hub: TestHub,
  forAgent?: { readonly createTopics: boolean; readonly topics?: string[] },
  who?: Record<string, string>,
) {
  made += 1;
  const page = await browser(hub, who);
  const { status, payload } = await tokens(
    hub,
    page,
    "issue",
    issue(`token-${made}`, forAgent ? { forAgent } : {}),
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return { ...payload, page, headers: bearer(payload.token) };
}
/** The topics that this person's page offers for a token. */
export async function ownTopics(hub: TestHub, headers: Record<string, string>) {
  const { status, payload } = await ask(
    hub,
    "feed",
    TOPIC_OWN_PATH,
    headers,
    frame("topic.own", {}),
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return payload as unknown as OwnTopics;
}
export const AGENT = { createTopics: true };

/** One call, with everything that the caller is told. */
export async function send<Payload = Readonly<Record<string, unknown>>>(
  hub: TestHub,
  headers: Record<string, string>,
  kind: keyof TopicCalls,
  payload: object,
) {
  const path = {
    "topic.write": TOPIC_WRITE_PATH,
    "topic.read": TOPIC_READ_PATH,
    "topic.wait": TOPIC_WAIT_PATH,
    "decision.ask": DECISION_ASK_PATH,
    "task.write": TASK_WRITE_PATH,
  }[kind];
  const response = await fetch(`${hub.listeners.feed.origin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(frame(kind, payload)),
  });
  const body = (await response.json()) as { payload: Payload };
  return { status: response.status, payload: body.payload };
}

export interface Lead extends TopicReceipt {
  readonly leadKey: string;
}
/** What a session asks that waits, unless a test changes that. */
export const waitOf = (
  { topicId, term, leadKey }: Lead,
  changed: Partial<TopicWait> = {},
) => ({ topicId, term, leadKey, after: 0, waitMs: 0, ...changed });
/** Every operation on one topic, as a session with this lead would send it. */
export const everyCall = (lead: Lead, key = "any") =>
  [
    ["topic.read", { view: "resume", topicId: lead.topicId }],
    [
      "topic.read",
      { view: "resume", topicId: lead.topicId, since: lead.revision },
    ],
    ["topic.read", { view: "brief", topicId: lead.topicId }],
    ["topic.read", { view: "history", topicId: lead.topicId }],
    ["topic.read", { view: "question", topicId: lead.topicId, number: 1 }],
    ["topic.wait", waitOf(lead)],
    [
      "topic.write",
      {
        act: "lead",
        topicId: lead.topicId,
        revision: lead.revision,
        idempotencyKey: `${key}-lead`,
      },
    ],
    [
      "topic.write",
      {
        act: "brief",
        ...led(lead),
        brief: { nextAct: "Mine", owed: "", running: "", cautions: "" },
        idempotencyKey: `${key}-brief`,
      },
    ],
    [
      "topic.write",
      {
        act: "journal",
        ...led(lead),
        text: "Mine",
        idempotencyKey: `${key}-journal`,
      },
    ],
    ["topic.write", reportOf(lead, {}, `${key}-report`)],
    [
      "decision.ask",
      {
        ...led(lead),
        questions: questions(1),
        idempotencyKey: `${key}-ask`,
      },
    ],
    ["topic.read", { view: "task", topicId: lead.topicId, number: 1 }],
    [
      "task.write",
      {
        act: "add",
        ...led(lead),
        task: aTask(),
        idempotencyKey: `${key}-task`,
      },
    ],
    [
      "task.write",
      {
        act: "reopen",
        ...led(lead),
        number: 1,
        reason: "Mine",
        idempotencyKey: `${key}-reopen`,
      },
    ],
  ] as const;

/** The four fields that every write of the lead names. */
export const led = ({ topicId, revision, term, leadKey }: Lead) => ({
  topicId,
  revision,
  term,
  leadKey,
});

/** What a session reports that was told "D1 right", unless a test changes that. */
export const reportOf = (
  lead: Lead,
  changed: object = {},
  idempotencyKey = `report-${++made}`,
) => ({
  act: "report" as const,
  ...led(lead),
  report: {
    quote: "D1 right, as you say.",
    answers: [{ number: 1, version: 1, option: "b" }],
    ...changed,
  },
  idempotencyKey,
});

export async function newTopic(
  hub: TestHub,
  headers: Record<string, string>,
  changed: object = {},
): Promise<Lead> {
  made += 1;
  const { status, payload } = await send<Lead>(hub, headers, "topic.write", {
    act: "create",
    title: "Where the shelf goes",
    idempotencyKey: `create-${made}`,
    ...changed,
  });
  assert.equal(status, 200, JSON.stringify(payload));
  return payload;
}

/** An ordinary question, unless a test changes that. */
export function question(
  id: string,
  {
    cls = "design",
    options = {},
    ...changed
  }: { cls?: string; options?: object } & Partial<AskedQuestion> = {},
): AskedQuestion {
  const option = (key: string, name: string) => ({
    id: key,
    name,
    summary: `${name} for ${id}.`,
    pay: ["Some work."],
    reversible: true,
    ...options,
  });
  return {
    wording: {
      schema: "parked-decision/v1",
      class: cls,
      call: {
        id,
        question: `Which way for ${id}?`,
        options: [option("a", "Left"), option("b", "Right")],
        recommended: "b",
        why: "It is shorter.",
      },
      steps: ["Choose one."],
      alreadyDone: "Both were measured.",
    },
    holdsUp: ["The drawing of the page"],
    stopped: false,
    effects: { a: "The left one is built.", b: "The right one is built." },
    ...changed,
  };
}
/** Something that only the person can do, unless a test changes that. */
export const aTask = ({
  wording,
  ...changed
}: Partial<AskedTask> = {}): AskedTask => ({
  wording: {
    title: "Put the new key into the vault",
    steps: ["Open https://vault.example.com/keys", "Paste the key there"],
    ...wording,
  },
  ...changed,
});
/** What a command sends that knows tasks. */
export const knowing = (headers: Record<string, string>) => ({
  ...headers,
  [TASKS_HEADER]: "1",
});

/** One step of the lead with a task, which has to be taken. */
export async function taskStep(
  hub: TestHub,
  headers: Record<string, string>,
  lead: Lead,
  step: object,
): Promise<Lead & TaskReceipt> {
  made += 1;
  const { status, payload } = await send<TaskReceipt>(
    hub,
    headers,
    "task.write",
    { ...led(lead), idempotencyKey: `task-${made}`, ...step },
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return { ...lead, ...payload };
}
export const added = (
  hub: TestHub,
  headers: Record<string, string>,
  lead: Lead,
  task: AskedTask = aTask(),
  changed: object = {},
) => taskStep(hub, headers, lead, { act: "add", task, ...changed });

export const questions = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => question(`Q${from + index}`));

export async function asked(
  hub: TestHub,
  headers: Record<string, string>,
  lead: Lead,
  list: readonly AskedQuestion[],
): Promise<Lead & AskReceipt> {
  made += 1;
  const { status, payload } = await send<AskReceipt>(
    hub,
    headers,
    "decision.ask",
    { ...led(lead), idempotencyKey: `ask-${made}`, questions: list },
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return { ...lead, ...payload };
}
