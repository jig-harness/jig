// Pure Hub rules for topic questions (no clock, database or network).
import { canonicalDigest } from "@jig/protocol/effect-journal";
import * as P from "@jig/protocol/topics";
import { actOfClass, type NeedAct } from "../../../../plugin/shared/acts.ts";
import { questionFits } from "../storage/question-record.ts";

/** Closed list of ordinary kinds (maintainer confirms; unlisted = protected). */
const ORDINARY = ["scope", "next-item", "design", "naming"] as const;
export { ORDINARY as ORDINARY_QUESTION_KINDS };
const ORDINARY_SET = new Set<string>(ORDINARY);
export const isOrdinaryQuestionKind = (k: string) => ORDINARY_SET.has(k);
export function classifyQuestionPolicy(
  { wording }: Pick<P.TopicQuestion, "wording">,
  act?: NeedAct,
) {
  const r: string[] = [];
  if (!ORDINARY_SET.has(wording.class)) r.push("kind-not-ordinary");
  if (actOfClass(wording.class) !== "Decide" || (act && act !== "Decide"))
    r.push("act-not-decide");
  const o = wording.call.options;
  if (!o.length) r.push("no-options");
  if (o.some((x) => x.reversible === false)) r.push("option-irreversible");
  if (o.some((x) => typeof x.reversible !== "boolean"))
    r.push("option-reversibility-unstated");
  return r.length
    ? { policy: "protected" as const, reason: r.join(", "), reasons: r }
    : { policy: "ordinary" as const, reason: "ordinary", reasons: r };
}
const cmp = (a: string, b: string) => (a < b ? -1 : Number(a > b));
const clean = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(clean);
  if (typeof v !== "object" || v === null) return v;
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = clean(x);
  return o;
};
const SHA = /^sha256:[0-9a-f]{64}$/;
export class TopicDigestError extends Error {
  readonly code: "conflicting-shelf-manifest" | "missing-shelf-manifest";
  constructor(code: TopicDigestError["code"], msg: string) {
    super(msg);
    this.code = code;
  }
}
function bad(c: TopicDigestError["code"], id: string, v: number): never {
  throw new TopicDigestError(c, `${id}@${v}`);
}
export function topicQuestionDigest(
  q: Pick<P.TopicQuestion, "wording" | "effects" | "evidence"> &
    Partial<Pick<P.TopicQuestion, "combinedOptions">>,
  shelf: readonly {
    shelfId: string;
    version: number;
    manifestDigest: string;
  }[] = [],
) {
  const md = new Map<string, string>();
  for (const { shelfId: id, version: v, manifestDigest: d } of shelf) {
    const k = `${id}\0${v}`;
    if (md.has(k) && md.get(k) !== d) bad("conflicting-shelf-manifest", id, v);
    md.set(k, d);
  }
  const rows = new Map<string, unknown>();
  for (const { shelfId: id, version: v, optionId = "" } of q.evidence) {
    const d = md.get(`${id}\0${v}`);
    if (!d || !SHA.test(d)) bad("missing-shelf-manifest", id, v);
    const k = `${id}\0${String(v).padStart(16, "0")}\0${optionId}`;
    rows.set(k, { shelfId: id, version: v, optionId, manifestDigest: d });
  }
  const comb: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(q.combinedOptions ?? {}))
    comb[k] = [...new Set(v)].sort(cmp);
  return canonicalDigest({
    schema: "topic-question-digest/v1",
    wording: clean(q.wording),
    effects: clean(q.effects),
    combinedOptions: comb,
    evidence: [...rows.keys()].sort(cmp).map((k) => rows.get(k)),
  });
}
export function orderTopicOptions<T extends { readonly id: string }>(
  options: readonly T[],
  recommended: string,
  combined: Readonly<Record<string, readonly string[]>> = {},
): T[] {
  const base = options
    .filter((o) => o.id === recommended)
    .concat(options.filter((o) => o.id !== recommended));
  const s = new Set(base.map((o) => o.id));
  const m = new Map(Object.entries(combined));
  const d = new Set<string>();
  const out: T[] = [];
  const ok = (o: T) =>
    !d.has(o.id) &&
    (m.get(o.id) ?? []).every((p) => p === o.id || !s.has(p) || d.has(p));
  for (let n = base.find(ok); n; n = base.find(ok)) {
    d.add(n.id);
    out.push(n);
  }
  return [...out, ...base.filter((o) => !d.has(o.id))];
}
export type TopicOrderKey = {
  askId?: string;
  stopped: boolean;
  dueAtMs: number | null;
  askedAtMs: number;
};
export const compareTopicQuestions = (a: TopicOrderKey, b: TopicOrderKey) =>
  Number(b.stopped) - Number(a.stopped) ||
  (a.dueAtMs ?? Infinity) - (b.dueAtMs ?? Infinity) ||
  a.askedAtMs - b.askedAtMs ||
  cmp(a.askId ?? "", b.askId ?? "");
export const orderTopicQuestions = <T extends TopicOrderKey>(
  qs: readonly T[],
) => [...qs].sort(compareTopicQuestions);
function cyclic(start: string, g: ReadonlyMap<string, readonly string[]>) {
  const seen = new Set<string>();
  const s = [...(g.get(start) ?? [])];
  for (let c = s.pop(); c !== undefined; c = s.pop()) {
    if (c === start) return true;
    if (seen.has(c)) continue;
    seen.add(c);
    s.push(...(g.get(c) ?? []));
  }
  return false;
}
type Fn = (n: number | null, code: string, message: string) => void;
type Ctx = { b: Map<string, number>; e: (a: string, b: string) => void; f: Fn };
function checkCombined(n: number, q: P.TopicQuestion, o: Set<string>, f: Fn) {
  const g = new Map<string, string[]>();
  for (const [k, ps] of Object.entries(q.combinedOptions)) {
    if (!o.has(k)) f(n, "unknown-option", k);
    for (const p of ps)
      if (p === k) f(n, "self-combined-option", k);
      else if (!o.has(p)) f(n, "unknown-option", p);
    const next = ps.filter((p) => p !== k && o.has(p));
    g.set(k, next);
  }
  for (const k of g.keys()) cyclic(k, g) && f(n, "combined-option-cycle", k);
}
function checkRefs(n: number, q: P.TopicQuestion, { e, f }: Ctx) {
  const qId = q.wording.call.id;
  const opts = new Set(q.wording.call.options.map((o) => o.id));
  const has = (o?: string) => o && !opts.has(o) && f(n, "unknown-option", o);
  for (const k of Object.keys(q.effects)) has(k);
  for (const o of opts)
    if (!Object.hasOwn(q.effects, o)) f(n, "missing-option-effect", o);
  for (const c of q.evidence) has(c.optionId);
  for (const l of q.links) {
    has(l.optionId);
    if (l.peerId === qId) f(n, "self-link", qId);
    else if (l.relation === "blocks") e(qId, l.peerId);
  }
  checkCombined(n, q, opts, f);
}
function checkOne(n: number, raw: unknown, ctx: Ctx) {
  const r = P.readTopicQuestion(raw);
  if (!r.ok) {
    const c = r.at === "question.wording" ? "invalid-wording" : "invalid-shape";
    return ctx.f(n, c, r.at);
  }
  const { wording: w } = r.value;
  if (!questionFits(w)) ctx.f(n, "invalid-wording", "questionFits");
  if (ctx.b.has(w.call.id)) ctx.f(n, "duplicate-question-id", w.call.id);
  else ctx.b.set(w.call.id, n);
  checkRefs(n, r.value, ctx);
}
export function checkAskCall(
  qs: readonly unknown[],
  existing: readonly { askId: string; peerId: string }[] = [],
) {
  const faults: {
    questionNumber: number | null;
    code: string;
    message: string;
  }[] = [];
  const f: Fn = (n, code, message) =>
    faults.push({ questionNumber: n, code, message });
  if (qs.length < 1 || qs.length > P.MAX_ASK_BATCH) {
    const code = qs.length < 1 ? "empty-call" : "too-many-questions";
    f(null, code, code);
    return { ok: false as const, faults };
  }
  const b = new Map<string, number>();
  const g = new Map<string, string[]>();
  const e = (a: string, x: string) => g.get(a)?.push(x) ?? g.set(a, [x]);
  for (const x of existing) e(x.askId, x.peerId);
  for (let i = 0; i < qs.length; i++) checkOne(i + 1, qs[i], { b, e, f });
  for (const [id, n] of b) cyclic(id, g) && f(n, "blocks-cycle", id);
  return { ok: faults.length === 0, faults };
}
