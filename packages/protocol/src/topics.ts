// Closed shapes and schema values for topics, questions, answers, tasks, links.
import { isParkedDecision, type ParkedDecision } from "./contract/entry.ts";
import * as S from "./rolling-upgrade/shape.ts";

export const TOPIC_VALUES = {
  topicStates: ["active", "archived", "frozen", "deleted"],
  chatModes: ["off", "notice", "full"],
  roles: ["owner", "may-lead", "member", "asked"],
  askKinds: ["decision", "task"],
  askStates: [
    "open",
    "answered",
    "checking",
    "done",
    "replaced",
    "withdrawn",
    "expired",
  ],
  policies: ["ordinary", "protected"],
  devices: ["phone", "computer", "unstated"],
  linkKinds: ["blocks", "replaces", "affects"],
  answerMethods: ["browser", "chat", "reported", "machine"],
  taskOutcomes: ["confirmed", "not-done", "on-word"],
} as const;
export const MAX_ASK_BATCH = 5;
export const MAX_QUESTION_BYTES = 8_192;
const V = TOPIC_VALUES;
const OPT = /^[A-Za-z0-9]{1,8}$/;
const id = S.text(S.IDENTIFIER_PATTERN);
const who = S.text(/^[A-Za-z0-9._:/@+-]{1,256}$/);
const optId = S.text(OPT);
const pos = S.safeInt(1);
const ms = S.safeInt(0, 8_640_000_000_000_000);
const nil = S.nullable;
const ok = <T>(value: T) => ({ ok: true as const, value });
const fail = (at: string) => ({ ok: false as const, at });
const txt =
  (n: number): S.ShapeReader<string> =>
  (v, at) =>
    typeof v === "string" && v.trim() !== "" && v.isWellFormed()
      ? S.boundedString(1, n)(v, at)
      : fail(at);
const wording: S.ShapeReader<ParkedDecision> = (v, at) =>
  isParkedDecision(v) ? ok(v) : fail(at);
type F = Readonly<Record<string, S.ShapeReader<unknown>>>;
function strict<R extends F, O extends F = Record<never, never>>(
  name: string,
  r: R,
  o?: O,
) {
  const base = S.closed(r, o);
  const known = new Set([...Object.keys(r), ...Object.keys(o ?? {})]);
  return (v: unknown, at = name) => {
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      for (const k of Object.keys(v))
        if (!known.has(k)) return fail(`${at}.${k}`);
    return base(v, at);
  };
}
const LINK = strict(
  "link",
  { relation: S.oneOf(V.linkKinds), peerId: id },
  { optionId: optId, closes: S.bool },
);
export function readTopicLink(v: unknown, at = "link") {
  const r = LINK(v, at);
  if (!r.ok || r.value.relation === "affects") return r;
  if (r.value.optionId !== undefined) return fail(`${at}.optionId`);
  return r.value.closes === true ? fail(`${at}.closes`) : r;
}
export const readShelfCitation = strict(
  "citation",
  { shelfId: id, version: pos },
  { optionId: optId },
);
export const readTopic = strict(
  "topic",
  {
    topicId: id,
    title: txt(256),
    owner: who,
    state: S.oneOf(V.topicStates),
    chat: S.oneOf(V.chatModes),
    changedAtMs: ms,
  },
  { brief: nil(txt(6_000)), endsAtMs: nil(ms) },
);
const ASK_REQ = {
  assignee: who,
  holdsUp: S.listOf(txt(256), 0, 32),
  stopped: S.bool,
};
const ASK_OPT = {
  dueAtMs: nil(ms),
  device: nil(S.oneOf(V.devices)),
  evidence: S.listOf(readShelfCitation, 0, 64),
  links: S.listOf(readTopicLink, 0, 64),
};
const ASK_S = S.closed({}, ASK_OPT);
const askDef = (x: S.ReadShape<typeof ASK_S>) => ({
  dueAtMs: x.dueAtMs ?? null,
  device: x.device ?? ("unstated" as const),
  evidence: x.evidence ?? [],
  links: x.links ?? [],
});
const QUESTION = strict(
  "question",
  { wording, ...ASK_REQ, effects: S.recordOf(OPT, txt(512), 64) },
  { ...ASK_OPT, combinedOptions: S.recordOf(OPT, S.listOf(optId, 1, 64), 64) },
);
export const readTopicQuestion = (v: unknown, at = "question") => {
  const r = QUESTION(v, at);
  if (!r.ok) return r;
  const q = r.value;
  return ok({ ...q, ...askDef(q), combinedOptions: q.combinedOptions ?? {} });
};
const ANSWER = strict(
  "answer",
  {
    askId: id,
    revision: pos,
    contentDigest: S.text(S.DIGEST_PATTERN),
    optionId: optId,
    actor: who,
    how: S.oneOf(V.answerMethods),
  },
  {
    reporter: nil(who),
    note: nil(txt(4_096)),
    replacesAnswerNo: nil(pos),
    recordedAtMs: nil(ms),
    outcome: nil(S.oneOf(V.taskOutcomes)),
  },
);
export const readTopicAnswer = (v: unknown, at = "answer") => {
  const r = ANSWER(v, at);
  if (!r.ok) return r;
  const rep = r.value.reporter != null;
  return (r.value.how === "reported") === rep ? r : fail(`${at}.reporter`);
};
const TASK = strict(
  "task",
  {
    title: txt(256),
    steps: S.listOf(txt(512), 1, 64),
    place: txt(256),
    minutes: S.safeInt(1, 10_080),
    check: txt(512),
    ...ASK_REQ,
  },
  ASK_OPT,
);
export const readTopicTask = (v: unknown, at = "task") => {
  const r = TASK(v, at);
  return r.ok ? ok({ ...r.value, ...askDef(r.value) }) : r;
};
export type ReadOk<T> = T extends { readonly ok: true; readonly value: infer V }
  ? V
  : never;
export type TopicLink = ReadOk<ReturnType<typeof readTopicLink>>;
export type ShelfCitation = ReadOk<ReturnType<typeof readShelfCitation>>;
export type Topic = ReadOk<ReturnType<typeof readTopic>>;
export type TopicQuestion = ReadOk<ReturnType<typeof readTopicQuestion>>;
export type TopicAnswer = ReadOk<ReturnType<typeof readTopicAnswer>>;
export type TopicTask = ReadOk<ReturnType<typeof readTopicTask>>;
