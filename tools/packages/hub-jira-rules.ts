// Scope: pure validation tables and helpers (ADF v1, permissions, visibility,
// fields, operations, properties and changelog diffing) for the Jira stand-in.
import { isRecord } from "../../lib/record.ts";
import type { StandInJiraIssue as Issue } from "./hub-jira-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

export class UnmodeledError extends HubFixtureError {
  constructor(what: string) {
    super(`the stand-in does not model this: ${what}`);
  }
}
export class MediaTypeError extends HubFixtureError {
  constructor(got: string | null) {
    super(
      `unsupported media type (expected application/json): ${got ?? "<none>"}`,
    );
  }
}
export function unmodeled(what: string): never {
  throw new UnmodeledError(what);
}
export function onlyKeys(
  o: Readonly<Obj>,
  allowed: ReadonlySet<string>,
  ctx: string,
) {
  for (const k of Object.keys(o)) if (!allowed.has(k)) unmodeled(`${ctx}.${k}`);
}
export type Obj = Record<string, unknown>;
export type SMap = Readonly<Record<string, string>>;
export const ws = (s: string) => new Set(s.split(" "));
const bl = Buffer.byteLength;
const ne = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const opt = (v: unknown) => v === undefined || typeof v === "string";
const kOk = (o: Obj, ks: string) => Object.keys(o).every((k) => ws(ks).has(k));
const sMap = <T>(s: string, sep: string, fn: (p: string[]) => [string, T]) =>
  Object.fromEntries(s.split(sep).map((e) => fn(e.split(":"))));

export const STATUSES = {
  new: { id: "1", name: "To Do" },
  indeterminate: { id: "3", name: "In Progress" },
  done: { id: "5", name: "Done" },
} as const;
export const status = (k: keyof typeof STATUSES) => ({
  ...STATUSES[k],
  statusCategory: { id: 2, key: k, name: STATUSES[k].name },
});
export type StandInStatus = ReturnType<typeof status>;
export const jiraTime = (ms: number, tz = "UTC") =>
  Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(tz)
    .toString({ fractionalSecondDigits: 3, timeZoneName: "never" })
    .replace("Z", "+0000")
    .replace(/([+-]\d\d):(\d\d)$/, "$1$2");

export type JiraActor = {
  readonly accountId: string;
  readonly displayName: string;
  readonly accountType: "atlassian" | "app" | "customer";
  readonly active: boolean;
};
type Actor = JiraActor;
type FMap = Readonly<Record<string, Obj>>;
export type StandInTransition = {
  id: string;
  name: string;
  to: StandInStatus;
  hasScreen: boolean;
  isConditional?: boolean;
  available?: boolean | ((i: Issue, a: Actor) => boolean);
  fields?: FMap | ((i: Issue, a: Actor) => FMap);
};
export type CustomFieldDef = {
  name?: string;
  type: "textfield" | "textarea" | "any";
  editable?: boolean;
  creatable?: boolean;
  operations?: readonly string[];
  allowedValues?: readonly unknown[];
};
export type WriteCall = {
  method: string;
  item: string;
  sub: string;
  q: SMap;
  rawText: string;
  body: unknown;
  actor: Actor;
  conflict: boolean;
  configError: boolean;
};
export type ChangelogEntry = {
  id: string;
  author?: Actor;
  created: string;
  visibleAtMs: number;
  items: readonly ChangeItem[];
};
export const DEFAULT_ACTOR: Actor = {
  accountId: "5b10:example",
  displayName: "Jig Hub",
  accountType: "atlassian",
  active: true,
};
const W_PERMS = ws(
  "BROWSE_PROJECTS ASSIGN_ISSUES ASSIGNABLE_USER TRANSITION_ISSUES EDIT_ISSUES ADD_COMMENTS DELETE_OWN_COMMENTS DELETE_ALL_COMMENTS CREATE_ISSUES LINK_ISSUES",
);
export const G_PERMS = ws(
  "ADMINISTER BROWSE_USERS USER_PICKER CREATE_SHARED_OBJECTS MANAGE_GROUP_FILTER_SUBSCRIPTIONS BULK_CHANGE",
);
export const ALL_PERMS = new Set([
  ...W_PERMS,
  ...G_PERMS,
  ...ws(
    "ADMINISTER_PROJECTS DELETE_ISSUES RESOLVE_ISSUES CLOSE_ISSUES MOVE_ISSUES SET_ISSUE_SECURITY EDIT_ALL_COMMENTS EDIT_OWN_COMMENTS CREATE_ATTACHMENTS WORK_ON_ISSUES",
  ),
]);
const DEFAULT_TYPES = "10002:Task 10001:Story 10004:Bug 10003:Sub-task:1"
  .split(" ")
  .map((s) => {
    const [id = "", name = "", sub] = s.split(":");
    return { id, name, subtask: !!sub };
  });
export type IssueType = (typeof DEFAULT_TYPES)[number];
const PRIORITIES = "Highest High Medium Low Lowest"
  .split(" ")
  .map((name, i) => ({ id: String(i + 1), name }));
export const LINK_TYPES = [
  { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" },
  { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" },
] as const;

type TrMap = Readonly<Record<string, readonly StandInTransition[]>>;
function defaultTransitions(): TrMap {
  const res = {
    key: "resolution",
    name: "Resolution",
    required: true,
    hasDefaultValue: false,
    operations: ["set"],
    schema: { type: "resolution", system: "resolution" },
    allowedValues: [
      { id: "10000", name: "Done" },
      { id: "10001", name: "Won't Do" },
    ],
  };
  const t = (id: string, name: string, k: keyof typeof STATUSES, f?: FMap) => ({
    id,
    name,
    to: status(k),
    hasScreen: !!f,
    ...(f ? { fields: f } : {}),
  });
  return {
    "1": [t("21", "Start Progress", "indeterminate")],
    "3": [
      t("11", "Stop Progress", "new"),
      t("31", "Done", "done", { resolution: res }),
    ],
    "5": [t("41", "Reopen", "indeterminate")],
  };
}
type CanFn = (
  a: Actor,
  p: string,
  c: { projectId?: string; issue?: Issue },
) => boolean;
type TrSrc = TrMap | ((i: Issue, a: Actor) => readonly StandInTransition[]);
type DefAsg = Actor | null | Readonly<Record<string, Actor | null>>;
export function defaultWriteState() {
  return {
    nowMs: () => 0,
    timeZone: "Europe/Amsterdam",
    searchLagMs: 0,
    historyLagMs: 0,
    expandChangelogLimit: 100,
    permissions: W_PERMS as ReadonlySet<string>,
    can: undefined as CanFn | undefined,
    issueSecurity: new Map<string, ReadonlySet<string>>(),
    memberships: new Map<string, { groups?: string[]; roles?: string[] }>(),
    overrideActors: new Set<string>(),
    requiredFields: {} as Readonly<Record<string, readonly string[]>>,
    customFields: {} as Record<string, CustomFieldDef>,
    issueTypes: DEFAULT_TYPES as readonly IssueType[],
    subtasksEnabled: true,
    issueLinkingEnabled: true,
    limits: {} as { commentsPerIssue?: number; linksPerIssue?: number },
    transitions: defaultTransitions() as TrSrc,
    defaultAssignee: null as DefAsg,
    knownUsers: new Map([[DEFAULT_ACTOR.accountId, DEFAULT_ACTOR]]),
  };
}
export type WriteState = ReturnType<typeof defaultWriteState>;
export const hasPerm = (
  st: WriteState,
  a: Actor,
  p: string,
  t?: Issue | string,
) => {
  const ctx =
    typeof t === "string"
      ? { projectId: t }
      : t
        ? { projectId: t.projectId, issue: t }
        : {};
  return st.can ? st.can(a, p, ctx) : st.permissions.has(p);
};
export const canViewIssue = (st: WriteState, a: Actor, i: Issue) =>
  hasPerm(st, a, "BROWSE_PROJECTS", i) &&
  (st.issueSecurity.get(i.id)?.has(a.accountId) ?? true);
export function canViewComment(st: WriteState, a: Actor, cm: Readonly<Obj>) {
  if (!isRecord(cm.visibility)) return true;
  const { type, identifier, value } = cm.visibility;
  const m = st.memberships.get(a.accountId);
  const bag = type === "group" ? m?.groups : m?.roles;
  return !!bag && [identifier, value].some((x) => ne(x) && bag.includes(x));
}
export function validVis(v: unknown) {
  if (!isRecord(v) || (v.type !== "group" && v.type !== "role")) return false;
  if (!kOk(v, "type value identifier") || !opt(v.value) || !opt(v.identifier))
    return false;
  return ne(v.value) || ne(v.identifier);
}
export const err = (s: number, ms: readonly string[], errors: SMap = {}) =>
  Response.json({ errorMessages: ms, errors }, { status: s });
const nItem = (i: ChangeItem) => ({
  ...i,
  from: i.from ?? "",
  fromString: i.fromString ?? "",
  to: i.to ?? "",
  toString: i.toString ?? "",
});
export const normLog = (xs: readonly Omit<ChangelogEntry, "visibleAtMs">[]) =>
  xs.map((e) => ({ ...e, items: e.items.map(nItem) }));

// Table-driven ADF v1 validator (strict Jira core subset).
const BLK = "paragraph bulletList orderedList codeBlock";
const ADF_G = sMap(
  `top:${BLK} heading blockquote rule panel expand table mediaGroup mediaSingle|in:text hardBreak mention emoji date status inlineCard|bq:${BLK} mediaGroup mediaSingle|li:${BLK} mediaSingle|pn:${BLK} heading rule|cl:${BLK} heading blockquote rule panel nestedExpand|tr:tableRow|td:tableCell tableHeader|md:media|tx:text|ls:listItem`,
  "|",
  ([k = "", v = ""]) => [k, ws(v)],
);
const ADF_SPEC = sMap(
  "paragraph:in::?localId heading:in::h blockquote:bq:1: bulletList:ls:1: orderedList:ls:1:?o listItem:li:1: codeBlock:tx::?language rule::: panel:pn:1:p expand:cl:1:?title nestedExpand:pn:1:?title table:tr:1: tableRow:td:1: tableCell:cl:1: tableHeader:cl:1: mediaGroup:md:1: mediaSingle:md:1: media:::m text:::text hardBreak:::?b mention:::u emoji:::e date:::d status:::s inlineCard:::c",
  " ",
  ([k = "", g = "", r = "", a = ""]) => [k, [g, r === "1", a] as const],
);
const PANELS = ws("info note warning success error custom");
const COLORS = ws("neutral purple blue red yellow green");
const PLAIN_M = ws("strong em strike underline code");
const hexC = (a: Obj) =>
  kOk(a, "color") && /^#[0-9a-fA-F]{6}$/.test(String(a.color));
const inR = (v: unknown, lo: number, hi: number) =>
  Number.isInteger(v) && Number(v) >= lo && Number(v) <= hi;
const mAttr = (a: Obj) =>
  a.type === "external"
    ? ne(a.url)
    : ws("file link").has(String(a.type)) && ne(a.id) && ne(a.collection);
const ATTR_FN: Readonly<Record<string, (a: Obj) => boolean>> = {
  h: (a) => inR(a.level, 1, 6) && opt(a.localId),
  o: (a) => a.order === undefined || Number.isInteger(a.order),
  p: (a) => PANELS.has(String(a.panelType)),
  m: mAttr,
  b: (a) => a.text === "\n",
  u: (a) => ne(a.id) && opt(a.text),
  e: (a) => ne(a.shortName),
  d: (a) => /^-?\d+$/.test(String(a.timestamp)),
  s: (a) => ne(a.text) && COLORS.has(String(a.color)),
  c: (a) =>
    kOk(a, "url data") &&
    (a.url === undefined
      ? isRecord(a.data)
      : a.data === undefined && ne(a.url)),
};
const MARK_A: Readonly<Record<string, (a: Obj) => boolean>> = {
  link: (a) => kOk(a, "href title") && ne(a.href) && opt(a.title),
  textColor: hexC,
  backgroundColor: hexC,
  subsup: (a) => kOk(a, "type") && (a.type === "sub" || a.type === "sup"),
};
function validAttr(rule: string, a: unknown) {
  if (!rule || rule === "text") return a === undefined;
  const o = rule.startsWith("?");
  if (a === undefined) return o;
  if (!isRecord(a)) return false;
  const k = o ? rule.slice(1) : rule;
  return ATTR_FN[k] ? ATTR_FN[k](a) : opt(a[k]);
}
function validMarks(marks: unknown) {
  if (marks === undefined) return true;
  if (!Array.isArray(marks)) return false;
  const seen = new Set<string>();
  for (const m of marks) {
    if (!isRecord(m) || !ne(m.type) || seen.has(m.type)) return false;
    if (!kOk(m, "type attrs")) return false;
    const ok = PLAIN_M.has(m.type)
      ? m.attrs === undefined
      : isRecord(m.attrs) && Boolean(MARK_A[m.type]?.(m.attrs));
    if (!ok) return false;
    seen.add(m.type);
  }
  const other = [...seen].some((t) => t !== "code" && t !== "link");
  return !(seen.has("code") && other);
}
function validAdfNode(
  n: unknown,
  al: ReadonlySet<string>,
  noM = false,
): boolean {
  if (!isRecord(n) || !ne(n.type) || !al.has(n.type)) return false;
  const spec = ADF_SPEC[n.type];
  if (!spec) return false;
  const [grp, req, rule] = spec;
  const ext = rule === "text" ? " text marks" : rule ? " attrs" : "";
  if (!kOk(n, `type${grp ? " content" : ""}${ext}`)) return false;
  if (!validAttr(rule, n.attrs)) return false;
  if (rule === "text")
    return ne(n.text) && !(noM && n.marks !== undefined) && validMarks(n.marks);
  if (n.content === undefined) return !req;
  const kids = ADF_G[grp];
  if (!kids || !Array.isArray(n.content) || (req && !n.content.length))
    return false;
  return n.content.every((c) => validAdfNode(c, kids, n.type === "codeBlock"));
}
export function isAdf(v: unknown): v is Readonly<Obj> {
  if (!isRecord(v) || v.type !== "doc" || v.version !== 1) return false;
  if (!Array.isArray(v.content) || !kOk(v, "type version content"))
    return false;
  const top = ADF_G.top as ReadonlySet<string>;
  return v.content.every((n) => validAdfNode(n, top));
}
function adfText(v: unknown): string {
  if (!isRecord(v)) return "";
  if (v.type === "text") return typeof v.text === "string" ? v.text : "";
  if (v.type === "hardBreak") return "\n";
  return Array.isArray(v.content) ? v.content.map(adfText).join("") : "";
}
export const dropped = () => {
  const errS = new ReadableStream({
    start: (c) => c.error(new HubFixtureError("killed")),
  });
  return new Response(errS);
};
export function findIssue(issues: Map<string, Issue>, key: string) {
  const exact = issues.get(key);
  if (exact) return exact;
  const up = key.toUpperCase();
  for (const i of issues.values()) if (i.key.toUpperCase() === up) return i;
  return undefined;
}
export const propFits = (k: string, v: string) =>
  bl(k) >= 1 && bl(k) <= 255 && bl(v) <= 32_768;
const labelOk = (v: unknown): v is string =>
  ne(v) && !/\s/.test(v) && bl(v) <= 255;
const prim = (v: unknown) =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const canonJson = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonJson).join(",")}]`;
  if (isRecord(v)) {
    const ks = Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort((a, b) => a.localeCompare(b));
    return `{${ks.map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
};
const sNull = (x: unknown) =>
  x == null ? null : prim(x) ? String(x) : canonJson(x);
export const isBlank = (v: unknown) =>
  v == null || v === "" || (Array.isArray(v) && v.length === 0);

const objLabel = (v: Readonly<Obj>) => {
  const raw = v.name ?? v.value ?? v.key ?? v.id;
  return prim(raw) ? String(raw) : canonJson(v);
};
const strOf = (x: unknown) => (isRecord(x) ? objLabel(x) : String(x));
function valPair(
  k: string,
  v: unknown,
): readonly [string | null, string | null] {
  if (v == null) return [null, null];
  if (k === "labels" && Array.isArray(v)) return [null, v.join(" ")];
  if (isRecord(v)) {
    if (k === "assignee")
      return [sNull(v.accountId), sNull(v.displayName ?? v.accountId)];
    if (k === "parent") return [sNull(v.id), sNull(v.key ?? v.id)];
    if (v.type === "doc") return [null, adfText(v)];
    return [sNull(v.id), objLabel(v)];
  }
  return [null, Array.isArray(v) ? v.map(strOf).join(", ") : String(v)];
}
function diffField(
  k: string,
  prevV: unknown,
  nextV: unknown,
  cfs: Readonly<Record<string, CustomFieldDef>>,
) {
  let [[from, fromString], [to, toTxt]] = [
    valPair(k, prevV),
    valPair(k, nextV),
  ];
  const cf = k.startsWith("customfield_");
  const byId = !cf || Boolean(cfs[k]?.allowedValues);
  if (byId && from !== null && from === to) return [];
  if (from === to && fromString === toTxt) {
    const pJ = prevV == null ? null : canonJson(prevV);
    const nJ = nextV == null ? null : canonJson(nextV);
    if (pJ === nJ) return [];
    [fromString, toTxt] = [pJ, nJ];
  }
  const ft: "jira" | "custom" = cf ? "custom" : "jira";
  const field = cf ? (cfs[k]?.name ?? k) : k;
  return [
    {
      field,
      fieldId: k,
      fieldtype: ft,
      from,
      fromString,
      to,
      toString: toTxt,
    },
  ];
}
export function fieldChanges(
  prev: Readonly<Obj>,
  next: Readonly<Obj>,
  cfs: Readonly<Record<string, CustomFieldDef>> = {},
) {
  return Object.entries(next).flatMap(([k, v]) =>
    diffField(k, prev[k], v, cfs),
  );
}
export type ChangeItem = ReturnType<typeof fieldChanges>[number];

export function matchOpt(val: unknown, allowed: readonly unknown[]) {
  for (const o of allowed) {
    if (o === val) return { v: o };
    if (!isRecord(o) || !isRecord(val)) continue;
    const ks = (["id", "name", "value"] as const).filter(
      (k) => val[k] !== undefined,
    );
    if (ks.length > 0 && ks.every((k) => val[k] === o[k])) return { v: o };
  }
  return undefined;
}
const defaultFor = (st: WriteState, pid: string): Actor | null => {
  const d = st.defaultAssignee;
  if (!d) return null;
  if ("accountId" in d && typeof d.accountId === "string") return d as Actor;
  return (d as Readonly<Record<string, Actor | null>>)[pid] ?? null;
};
const ASG_KEYS = ws("accountId name key");
export function resolveAssignee(
  body: unknown,
  st: WriteState,
  pid: string,
): Actor | null | Response {
  if (isRecord(body)) onlyKeys(body, ASG_KEYS, "assignee");
  const ks = isRecord(body)
    ? ["accountId", "name", "key"].filter((k) => k in body)
    : [];
  if (!isRecord(body) || ks.length !== 1 || !("accountId" in body))
    return err(400, ["Need accountId."]);
  if (body.accountId === null) return null;
  if (body.accountId === "-1") return defaultFor(st, pid);
  const u = ne(body.accountId) ? st.knownUsers.get(body.accountId) : undefined;
  return u?.active && hasPerm(st, u, "ASSIGNABLE_USER", pid)
    ? u
    : err(400, [], { accountId: "Bad user." });
}
export type FieldCtx = {
  issues: Map<string, Issue>;
  st: WriteState;
  a: Actor;
  pid: string;
  selfId?: string;
  isSub: boolean;
  ov?: boolean;
  mode: "create" | "edit" | "transition";
  screen?: FMap;
};
type Ctx = FieldCtx;
type FCheck = (v: unknown, c: Ctx) => { v: unknown } | string;
const adfOk = (v: unknown) => (v === null || isAdf(v) ? { v } : "ADF v1.");
function resolveParent(val: unknown, c: Ctx) {
  if (val === null || (isRecord(val) && val.none === true))
    return c.isSub ? "Parent req." : { v: null };
  if (!isRecord(val)) return "Bad parent.";
  const p = findIssue(c.issues, String(val.id ?? val.key ?? ""));
  const bad = !p || p.id === c.selfId || p.projectId !== c.pid;
  if (bad || !canViewIssue(c.st, c.a, p)) return "Bad parent.";
  const sub = isRecord(p.fields.issuetype) && p.fields.issuetype.subtask;
  return sub ? "Subtask parent." : { v: { id: p.id, key: p.key } };
}
const SYS_F: Readonly<Record<string, FCheck>> = {
  summary: (v) => (typeof v === "string" && v.trim() ? { v } : "Required."),
  description: adfOk,
  environment: adfOk,
  labels: (v) =>
    Array.isArray(v) && v.every(labelOk) ? { v: [...new Set(v)] } : "Bad.",
  priority: (v, c) => {
    const allowed = c.screen?.priority?.allowedValues;
    const values = Array.isArray(allowed) ? allowed : PRIORITIES;
    return v === null ? { v } : (matchOpt(v, values) ?? "Bad.");
  },
  assignee: (v, c) => {
    const r = resolveAssignee(
      v === null ? { accountId: null } : v,
      c.st,
      c.pid,
    );
    return r instanceof Response ? "Bad user." : { v: r };
  },
  parent: resolveParent,
};
const cfOps = (cf: CustomFieldDef, c: Ctx) =>
  !c.ov && (c.mode === "create" ? cf.creatable : cf.editable) === false
    ? undefined
    : (cf.operations ?? ["set"]);
export function fieldOps(k: string, c: Ctx): readonly string[] | undefined {
  if (c.mode === "transition") {
    const m = c.screen?.[k];
    if (!m) return undefined;
    return Array.isArray(m.operations) ? (m.operations as string[]) : ["set"];
  }
  if (SYS_F[k]) return k === "labels" ? ["add", "remove", "set"] : ["set"];
  const cf = c.st.customFields[k];
  if (cf) return cfOps(cf, c);
  return (c.st.requiredFields[c.pid] ?? []).includes(k) ? ["set"] : undefined;
}
const CF_OK: Readonly<Record<string, (v: unknown) => { v: unknown } | string>> =
  {
    textarea: adfOk,
    textfield: (v) => (v === null || typeof v === "string" ? { v } : "String."),
    any: (v) => ({ v }),
  };
export function coerceField(k: string, v: unknown, c: Ctx) {
  const m = c.screen?.[k];
  if (m?.required && isBlank(v)) return "Required.";
  const cf = c.st.customFields[k];
  const base = SYS_F[k]
    ? SYS_F[k](v, c)
    : cf
      ? (CF_OK[cf.type]?.(v) ?? { v })
      : { v };
  if (typeof base === "string") return base;
  const mAl = Array.isArray(m?.allowedValues) ? m.allowedValues : undefined;
  const al = mAl ?? cf?.allowedValues;
  return al && base.v !== null ? (matchOpt(base.v, al) ?? "Invalid.") : base;
}
type LVerb = (l: string[], v: unknown) => string[] | string;
const L_VERBS: Readonly<Record<string, LVerb>> = {
  add: (l, v) => (labelOk(v) ? (l.includes(v) ? l : [...l, v]) : "Bad."),
  remove: (l, v) => (typeof v === "string" ? l.filter((x) => x !== v) : "Bad."),
  set: (_l, v) =>
    Array.isArray(v) && v.every(labelOk) ? [...new Set(v)] : "Bad.",
};
function applyLabelOps(
  cur: readonly string[],
  ops: readonly Obj[],
  required = false,
) {
  let list = [...cur];
  for (const op of ops) {
    const verb = Object.keys(op)[0] ?? "";
    const fn = L_VERBS[verb];
    if (!fn) unmodeled(`update.${verb} on labels`);
    const next = fn(list, op[verb]);
    if (!Array.isArray(next)) return next;
    list = next;
  }
  return required && list.length === 0 ? "Required." : { v: list };
}
export function applyOps(
  k: string,
  cur: unknown,
  ops: unknown,
  al: readonly string[],
  c: Ctx,
) {
  if (!Array.isArray(ops) || ops.length === 0) return "Bad ops.";
  const bad = (o: unknown) =>
    !isRecord(o) ||
    Object.keys(o).length !== 1 ||
    !al.includes(Object.keys(o)[0] ?? "");
  if (ops.some(bad)) return "Bad op.";
  if (k === "labels")
    return applyLabelOps(
      (cur as string[] | undefined) ?? [],
      ops as Obj[],
      Boolean(c.screen?.labels?.required),
    );
  let val = cur;
  for (const op of ops as Obj[]) {
    const verb = Object.keys(op)[0] ?? "";
    if (verb !== "set") unmodeled(`update.${verb} on ${k}`);
    const r = coerceField(k, op.set, c);
    if (typeof r === "string") return r;
    val = r.v;
  }
  return { v: val };
}
