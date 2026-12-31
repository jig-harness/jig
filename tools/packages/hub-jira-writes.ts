// Scope: stateful write, history, comment, property, link and permission
// handlers for the Jira Cloud stand-in (`hub-jira-fixture.ts`).
import { isRecord } from "../../lib/record.ts";
import { parseMs } from "../../plugin/shared/time.ts";
import type {
  jiraIssue,
  StandInJiraIssue as Issue,
} from "./hub-jira-fixture.ts";
import * as R from "./hub-jira-rules.ts";

type Actor = R.JiraActor;
type Call = R.WriteCall;
type Obj = R.Obj;
type Ctx = R.FieldCtx;
type Bag = Map<string, unknown>;
type EMap = Record<string, string>;
type Proj = readonly [string, string];
type LinkRec = {
  id: string;
  type: (typeof R.LINK_TYPES)[number];
  inId: string;
  outId: string;
};
type ValidCm = { body: Readonly<Obj>; visibility?: Obj };
type Prep = { patch: Obj; props: Bag; cms: readonly ValidCm[] };
type WriteEnv = {
  url: () => string;
  ps: R.SMap;
  issues: Map<string, Issue>;
  properties: Map<string, Bag>;
  logs: Map<string, R.ChangelogEntry[]>;
  pageSize?: number | undefined;
  st: R.WriteState;
  mk: typeof jiraIssue;
  save: (i: Issue, w: boolean) => void;
  mkLog: (
    a: Actor,
    items: readonly R.ChangeItem[],
    now: number,
  ) => R.ChangelogEntry;
  pushLog: (id: string, ent: R.ChangelogEntry) => void;
  chk: (s: string, v: unknown) => void;
  reply: (
    i: Issue,
    n?: readonly string[],
    e?: string,
    p?: readonly string[],
    bag?: ReadonlyMap<string, unknown>,
    extraLog?: R.ChangelogEntry,
  ) => Response;
};
const CREATE_KEYS = R.ws("fields update properties transition");
const EDIT_KEYS = R.ws("fields update properties");
const TR_KEYS = R.ws("fields update properties transition");
const TR_REF_KEYS = R.ws("id");
const ASG_KEYS = R.ws("accountId name key");
const CM_KEYS = R.ws("body visibility");
const LINK_REF_KEYS = R.ws("id key");
const LINK_TYPE_KEYS = R.ws("id name");
const EDIT_Q_BOOL = R.ws(
  "overrideScreenSecurity overrideEditableFlag returnIssue",
);
const EDIT_Q_KEYS = R.ws(
  "overrideScreenSecurity overrideEditableFlag returnIssue expand",
);
function checkEditQuery(q: R.SMap) {
  for (const [k, v] of Object.entries(q)) {
    if (!EDIT_Q_KEYS.has(k)) R.unmodeled(`PUT /issue ?${k}`);
    if (EDIT_Q_BOOL.has(k) && v !== "true" && v !== "false")
      R.unmodeled(`PUT /issue ?${k}=${v}`);
  }
  if (q.expand !== undefined) {
    const parts = q.expand.split(",").filter(Boolean);
    const extra = parts.find((x) => x !== "changelog");
    if (extra) R.unmodeled(`PUT /issue ?expand=${extra}`);
    if (parts.length > 0 && q.returnIssue !== "true")
      R.unmodeled("PUT /issue ?expand without returnIssue=true");
  }
}
const findProj = (ps: R.SMap, v: unknown) =>
  isRecord(v)
    ? Object.entries(ps).find(([id, k]) => v.id === id || v.key === k)
    : undefined;
const isSub = (i: Issue) =>
  Boolean(isRecord(i.fields.issuetype) && i.fields.issuetype.subtask);
const linksOf = (i: Issue) =>
  (i.fields.issuelinks as { id?: string }[] | undefined) ?? [];
const isR = (v: unknown): v is Response => v instanceof Response;
const res0 = (status: number) => new Response(null, { status });
const bad = (m: string, fs?: R.SMap) => R.err(400, fs ? [] : [m], fs);
const miss = () => R.err(404, ["Not found."]);

export function createWriteHandlers(env: WriteEnv) {
  const { issues, properties, st, ps, save, mkLog, pushLog, chk: check } = env;
  const comments = new Map<string, Obj[]>();
  const links = new Map<string, LinkRec>();
  let [issueSeq, seq] = [20_000, 0];
  const peekIssueId = () => {
    let n = issueSeq + 1;
    while (issues.has(String(n))) n++;
    return n;
  };
  const nextId = () => String(10_000 + ++seq);
  const can = (a: Actor, p: string, tgt?: Issue | string) =>
    R.hasPerm(st, a, p, tgt);
  const vis = (a: Actor, k: string) => {
    const i = R.findIssue(issues, k);
    return i && R.canViewIssue(st, a, i) ? i : undefined;
  };
  const withVis = (c: Call, fn: (i: Issue) => Response) => {
    const i = vis(c.actor, c.item);
    return i ? fn(i) : miss();
  };
  const json = (s: string, v: unknown, status = 200) => {
    check(s, v);
    return Response.json(v, { status });
  };
  const buildNext = (i: Issue, patch: Obj, now: number): Issue => {
    const fields: Obj = { ...i.fields, ...patch };
    if ("parent" in patch && patch.parent === null) delete fields.parent;
    return {
      ...i,
      updatedMs: now,
      indexedMs: now + st.searchLagMs,
      fields,
    };
  };
  const touch = (i: Issue, patch: Obj) => {
    const next = buildNext(i, patch, st.nowMs());
    save(next, true);
    return next;
  };
  const mkCtx = (
    mode: Ctx["mode"],
    a: Actor,
    pid: string,
    ex?: Partial<Ctx>,
  ): Ctx => ({ issues, st, a, pid, isSub: false, mode, ...ex });

  function commitWrite(
    i: Issue,
    p: Prep,
    a: Actor,
    ex?: Obj,
    replyExpand?: string,
  ) {
    const now = st.nowMs();
    const patch = { ...p.patch, ...ex };
    const items = R.fieldChanges(i.fields, patch, st.customFields);
    const next = buildNext(i, patch, now);
    const ent = items.length > 0 ? mkLog(a, items, now) : undefined;
    const cmT = p.cms.length > 0 ? R.jiraTime(now, st.timeZone) : "";
    const cmRecs = p.cms.map((cm, idx) =>
      buildComment(next, a, cm, String(10_000 + seq + 1 + idx), cmT),
    );
    const bag =
      replyExpand !== undefined
        ? p.props.size > 0
          ? new Map([...(properties.get(i.id) ?? []), ...p.props])
          : properties.get(i.id)
        : undefined;
    const reply =
      replyExpand !== undefined
        ? env.reply(next, undefined, replyExpand, undefined, bag, ent)
        : undefined;
    save(next, true);
    if (p.props.size > 0) {
      const cur = properties.get(i.id) ?? new Map<string, unknown>();
      for (const [k, v] of p.props) cur.set(k, v);
      properties.set(i.id, cur);
    }
    for (const rec of cmRecs) storeComment(next, rec);
    if (ent) pushLog(i.id, ent);
    return { next, reply };
  }
  function validateProps(list: unknown): Bag | Response {
    const ups: Bag = new Map();
    if (list === undefined) return ups;
    if (!Array.isArray(list)) return bad("Bad props.");
    for (const e of list) {
      if (
        !isRecord(e) ||
        typeof e.key !== "string" ||
        e.value === undefined ||
        !R.propFits(e.key, JSON.stringify(e.value))
      )
        return bad("", { properties: "Bad prop." });
      ups.set(e.key, e.value);
    }
    return ups;
  }
  function checkComment(
    i: Issue,
    body: unknown,
    a: Actor,
    deny: 400 | 404,
    extra = 0,
  ): ValidCm | Response {
    if (isRecord(body)) R.onlyKeys(body, CM_KEYS, "comment");
    if (!can(a, "ADD_COMMENTS", i)) return R.err(deny, ["Denied."]);
    const cap = st.limits.commentsPerIssue;
    if (cap !== undefined && (comments.get(i.id)?.length ?? 0) + extra >= cap)
      return R.err(413, ["Limit."]);
    if (!isRecord(body) || !R.isAdf(body.body))
      return bad("", { body: "ADF v1." });
    const v = body.visibility;
    if (
      v !== undefined &&
      (!R.validVis(v) || !R.canViewComment(st, a, { visibility: v }))
    )
      return bad("", { visibility: "Bad." });
    return {
      body: body.body,
      ...(isRecord(v) ? { visibility: { ...v } } : {}),
    };
  }
  function buildComment(
    i: Issue,
    a: Actor,
    cm: ValidCm,
    id: string,
    t: string,
  ): Obj {
    const self = `${env.url()}/rest/api/3/issue/${i.id}/comment/${id}`;
    const v = cm.visibility ? { visibility: cm.visibility } : {};
    return {
      id,
      self,
      author: a,
      updateAuthor: a,
      body: cm.body,
      created: t,
      updated: t,
      jsdPublic: true,
      ...v,
    };
  }
  function storeComment(i: Issue, rec: Obj) {
    seq++;
    const list = comments.get(i.id) ?? [];
    list.push(rec);
    comments.set(i.id, list);
    touch(i, {});
    return rec;
  }
  function applyF(fIn: Obj, uIn: Obj, c: Ctx, p: Obj, errs: EMap) {
    for (const [k, v] of Object.entries(fIn)) {
      if (k in uIn) errs[k] = "In both.";
      if (c.mode === "create" && (k === "project" || k === "issuetype"))
        continue;
      const ops = R.fieldOps(k, c);
      const r = ops?.includes("set") ? R.coerceField(k, v, c) : "Not allowed.";
      if (typeof r === "string") errs[k] = r;
      else p[k] = r.v;
    }
  }
  function tryCm(
    ops: unknown,
    al: readonly string[],
    c: Ctx,
  ): ValidCm[] | string | Response {
    if (!Array.isArray(ops) || ops.length === 0) return "Bad ops.";
    const out: ValidCm[] = [];
    const t = c.selfId ? issues.get(c.selfId) : undefined;
    for (const op of ops) {
      if (!isRecord(op) || Object.keys(op).length !== 1) return "Bad op.";
      const verb = Object.keys(op)[0] ?? "";
      if (!al.includes(verb)) return "Bad op.";
      if (verb !== "add" || !t) R.unmodeled(`update.${verb} on comment`);
      const cv = checkComment(t, op.add, c.a, 400, out.length);
      if (isR(cv)) return cv;
      out.push(cv);
    }
    return out;
  }
  function applyOneU(
    k: string,
    cur: unknown,
    ops: unknown,
    c: Ctx,
    p: Obj,
    errs: EMap,
  ): ValidCm[] | Response | undefined {
    if (k === "comment" && c.mode === "edit")
      R.unmodeled("PUT /issue update.comment");
    const al = R.fieldOps(k, c);
    if (!al) {
      errs[k] = "Not allowed.";
      return undefined;
    }
    if (k === "comment") {
      const cv = tryCm(ops, al, c);
      if (isR(cv)) return cv;
      if (typeof cv === "string") errs[k] = cv;
      else return cv;
      return undefined;
    }
    const r = R.applyOps(k, cur, ops, al, c);
    if (typeof r === "string") errs[k] = r;
    else p[k] = r.v;
    return undefined;
  }
  function applyU(cur: Readonly<Obj>, uIn: Obj, c: Ctx, p: Obj, errs: EMap) {
    let cms: ValidCm[] = [];
    for (const [k, ops] of Object.entries(uIn)) {
      const res = applyOneU(k, cur[k], ops, c, p, errs);
      if (isR(res)) return res;
      if (res) cms = res;
    }
    return cms;
  }
  function applyScreenDefaults(
    c: Ctx,
    fIn: Obj,
    uIn: Obj,
    patch: Obj,
    errs: EMap,
  ) {
    for (const [k, m] of Object.entries(c.screen ?? {})) {
      if (k in fIn || k in uIn) continue;
      if (m.hasDefaultValue) {
        if (m.defaultValue === undefined) R.unmodeled(`defaultValue for ${k}`);
        const r = R.coerceField(k, m.defaultValue, c);
        if (typeof r === "string") errs[k] = r;
        else patch[k] = r.v;
      } else if (m.required) {
        errs[k] = "Required.";
      }
    }
  }
  function preparePatch(cur: Readonly<Obj>, body: Obj, c: Ctx) {
    const fIn = isRecord(body.fields) ? body.fields : {};
    const uIn = isRecord(body.update) ? body.update : {};
    const [errs, patch]: [Record<string, string>, Obj] = [{}, {}];
    applyF(fIn, uIn, c, patch, errs);
    const cms = applyU(cur, uIn, c, patch, errs);
    if (isR(cms)) return cms;
    applyScreenDefaults(c, fIn, uIn, patch, errs);
    if (Object.keys(errs).length > 0) return bad("", errs);
    const props = validateProps(body.properties);
    return isR(props) ? props : { patch, props, cms };
  }
  const offered = (i: Issue, a: Actor) => {
    if (typeof st.transitions === "function") return st.transitions(i, a);
    const sid = isRecord(i.fields.status)
      ? String(i.fields.status.id ?? "")
      : "";
    return st.transitions[sid] ?? [];
  };
  const avail = (t: R.StandInTransition, i: Issue, a: Actor) =>
    typeof t.available === "function"
      ? t.available(i, a)
      : (t.available ?? true);
  const scrOf = (t: R.StandInTransition, i: Issue, a: Actor) =>
    typeof t.fields === "function" ? t.fields(i, a) : (t.fields ?? {});
  type TrPlan = { ch: R.StandInTransition; prep: Prep };
  function planTr(i: Issue, body: Obj, a: Actor): TrPlan | Response {
    if (!can(a, "TRANSITION_ISSUES", i)) return bad("Denied.");
    if (!isRecord(body.transition)) return bad("Need id.");
    R.onlyKeys(body.transition, TR_REF_KEYS, "transition");
    if (typeof body.transition.id !== "string") return bad("Need id.");
    const tid = body.transition.id;
    const ch = offered(i, a).find((t) => t.id === tid && avail(t, i, a));
    if (!ch) return bad("Not offered.");
    const ex = { selfId: i.id, isSub: isSub(i), screen: scrOf(ch, i, a) };
    const prep = preparePatch(
      i.fields,
      body,
      mkCtx("transition", a, i.projectId, ex),
    );
    return isR(prep) ? prep : { ch, prep };
  }
  function runTr(i: Issue, body: Obj, a: Actor) {
    const plan = planTr(i, body, a);
    if (isR(plan)) return plan;
    commitWrite(i, plan.prep, a, { status: plan.ch.to });
    return undefined;
  }
  function listTr(i: Issue, c: Call) {
    const exp = (c.q.expand ?? "").split(",").includes("transitions.fields");
    const inc = c.q.includeUnavailableTransitions === "true";
    const src = can(c.actor, "TRANSITION_ISSUES", i) ? offered(i, c.actor) : [];
    const ts = src.flatMap((t) => {
      const ok = avail(t, i, c.actor);
      if ((!inc && !ok) || (c.q.transitionId && t.id !== c.q.transitionId))
        return [];
      const cond =
        t.isConditional !== undefined ? { isConditional: t.isConditional } : {};
      const flds = exp ? { fields: scrOf(t, i, c.actor) } : {};
      return [
        {
          id: t.id,
          name: t.name,
          to: t.to,
          hasScreen: t.hasScreen,
          isAvailable: ok,
          ...cond,
          ...flds,
        },
      ];
    });
    return json("Transitions", { expand: "transitions", transitions: ts });
  }
  const transitions = (c: Call) =>
    withVis(c, (i) => {
      if (c.method === "GET") return listTr(i, c);
      for (const k of Object.keys(c.q)) R.unmodeled(`POST /transitions ?${k}`);
      if (!isRecord(c.body)) return bad("Body.");
      R.onlyKeys(c.body, TR_KEYS, "POST /transitions body");
      if (c.conflict) return res0(409);
      return c.configError
        ? R.err(422, ["Config."])
        : (runTr(i, c.body, c.actor) ?? res0(204));
    });
  const assign = (c: Call) =>
    withVis(c, (i) => {
      if (isRecord(c.body)) R.onlyKeys(c.body, ASG_KEYS, "PUT /assignee body");
      if (!can(c.actor, "ASSIGN_ISSUES", i)) return R.err(403, ["Denied."]);
      const target = R.resolveAssignee(c.body, st, i.projectId);
      if (isR(target)) return target;
      const now = st.nowMs();
      const items = R.fieldChanges(
        i.fields,
        { assignee: target },
        st.customFields,
      );
      const ent = items.length > 0 ? mkLog(c.actor, items, now) : undefined;
      save(buildNext(i, { assignee: target }, now), true);
      if (ent) pushLog(i.id, ent);
      return res0(204);
    });
  const isOv = (q: R.SMap) =>
    q.overrideScreenSecurity === "true" || q.overrideEditableFlag === "true";
  function checkEdit(i: Issue, c: Call) {
    const canOv =
      st.overrideActors.has(c.actor.accountId) && can(c.actor, "ADMINISTER");
    if (isOv(c.q) && !canOv) return R.err(403, ["Admin."]);
    if (!can(c.actor, "EDIT_ISSUES", i)) return bad("Denied.");
    if (!isRecord(c.body) || Object.keys(c.body).length === 0)
      return bad("Body.");
    return c.conflict
      ? res0(409)
      : c.configError
        ? R.err(422, ["Config."])
        : undefined;
  }
  const edit = (c: Call) =>
    withVis(c, (i) => {
      checkEditQuery(c.q);
      if (isRecord(c.body)) R.onlyKeys(c.body, EDIT_KEYS, "PUT /issue body");
      const denied = checkEdit(i, c);
      if (denied) return denied;
      const ex = { selfId: i.id, isSub: isSub(i), ov: isOv(c.q) };
      const prep = preparePatch(
        i.fields,
        c.body as Obj,
        mkCtx("edit", c.actor, i.projectId, ex),
      );
      if (isR(prep)) return prep;
      const exp = c.q.returnIssue === "true" ? (c.q.expand ?? "") : undefined;
      const { reply } = commitWrite(i, prep, c.actor, undefined, exp);
      return reply ?? res0(204);
    });
  function checkCreatePerms(proj: Proj | undefined, c: Call) {
    const browse = proj
      ? can(c.actor, "BROWSE_PROJECTS", proj[0])
      : Object.keys(ps).some((p) => can(c.actor, "BROWSE_PROJECTS", p));
    if (!browse) return R.err(403, ["Denied."]);
    if (proj && !can(c.actor, "CREATE_ISSUES", proj[0])) return bad("Denied.");
    return c.configError ? R.err(422, ["Config."]) : undefined;
  }
  function createErrs(f: Obj, proj?: Proj) {
    const errs: Record<string, string> = {};
    if (!proj) errs.project = "Required.";
    const it = R.matchOpt(f.issuetype, st.issueTypes)?.v as
      | R.IssueType
      | undefined;
    if (!it || (it.subtask && !st.subtasksEnabled)) errs.issuetype = "Invalid.";
    if (it?.subtask && f.parent == null) errs.parent = "Required.";
    if (typeof f.summary !== "string" || !f.summary.trim())
      errs.summary = "Required.";
    for (const r of proj ? (st.requiredFields[proj[0]] ?? []) : [])
      if (R.isBlank(f[r])) errs[r] = "Required.";
    return Object.keys(errs).length > 0 || !proj || !it
      ? bad("", errs)
      : { proj, it };
  }
  function planCreateTr(i: Issue, tr: unknown, a: Actor) {
    if (tr === undefined) return { trPlan: undefined, meta: {} };
    const res = planTr(i, { transition: tr }, a);
    const ok = !isR(res);
    const ec = { errorMessages: ok ? [] : ["Failed."], errors: {} };
    return {
      trPlan: ok ? res : undefined,
      meta: {
        transition: { status: ok ? 200 : res.status, errorCollection: ec },
      },
    };
  }
  function create(c: Call) {
    for (const k of Object.keys(c.q)) R.unmodeled(`POST /issue ?${k}`);
    if (!isRecord(c.body) || !isRecord(c.body.fields)) return bad("fields.");
    R.onlyKeys(c.body, CREATE_KEYS, "POST /issue body");
    if (isRecord(c.body.transition))
      R.onlyKeys(c.body.transition, TR_REF_KEYS, "POST /issue transition");
    const proj = findProj(ps, c.body.fields.project);
    const denied = checkCreatePerms(proj, c);
    if (denied) return denied;
    const ok = createErrs(c.body.fields, proj);
    if (isR(ok)) return ok;
    const ctx = mkCtx("create", c.actor, ok.proj[0], { isSub: ok.it.subtask });
    const prep = preparePatch({ labels: [] }, c.body, ctx);
    if (isR(prep)) return prep;
    const nums = [...issues.values()]
      .filter((x) => x.projectId === ok.proj[0])
      .map((x) => Number(/-(\d+)$/.exec(x.key)?.[1] ?? 0));
    const [num, now, idNum] = [
      Math.max(0, ...nums) + 1,
      st.nowMs(),
      peekIssueId(),
    ];
    const labels = Array.isArray(prep.patch.labels) ? prep.patch.labels : [];
    const meta = {
      id: String(idNum),
      key: `${ok.proj[1]}-${num}`,
      projectId: ok.proj[0],
      createdMs: now,
      indexedMs: now + st.searchLagMs,
    };
    const flds = { ...prep.patch, labels, issuetype: ok.it };
    const issue = env.mk(num, now, flds, meta);
    const { trPlan, meta: trMeta } = planCreateTr(
      issue,
      c.body.transition,
      c.actor,
    );
    const self = `${env.url()}/rest/api/3/issue/${issue.id}`;
    const resB = { id: issue.id, key: issue.key, self, ...trMeta };
    const reply = json("CreatedIssue", resB, 201);
    if (trPlan) R.jiraTime(now, st.timeZone);
    issueSeq = idNum;
    save(issue, true);
    if (prep.props.size > 0) properties.set(issue.id, prep.props);
    if (trPlan)
      commitWrite(issue, trPlan.prep, c.actor, { status: trPlan.ch.to });
    return reply;
  }
  const badMax = (q: R.SMap) =>
    q.maxResults !== undefined && Number(q.maxResults) < 1;
  const pageSlice = <T>(all: readonly T[], q: R.SMap) => {
    const startAt = Number(q.startAt ?? 0);
    const cap = Math.min(100, env.pageSize ?? 100);
    const maxResults = Math.min(cap, Number(q.maxResults ?? cap));
    const slice = all.slice(startAt, startAt + maxResults);
    return { startAt, maxResults, total: all.length, slice };
  };
  const changelog = (c: Call) =>
    withVis(c, (i) => {
      if (badMax(c.q)) return bad("Bad maxResults.");
      const now = st.nowMs();
      const all = (env.logs.get(i.id) ?? []).filter(
        (e) => e.visibleAtMs <= now,
      );
      const { slice, ...pg } = pageSlice(all, c.q);
      const values = slice.map(({ visibleAtMs: _, ...rest }) => rest);
      const isLast = pg.startAt + values.length >= pg.total;
      const qs = (at: number) =>
        `${env.url()}/rest/api/3/issue/${i.id}/changelog?startAt=${at}&maxResults=${pg.maxResults}`;
      const next = isLast ? {} : { nextPage: qs(pg.startAt + values.length) };
      const page = { self: qs(pg.startAt), ...pg, isLast, ...next, values };
      check("PageBeanChangelog", { ...page, values: R.normLog(values) });
      return Response.json(page);
    });
  function listComments(list: readonly Obj[], c: Call) {
    if (badMax(c.q)) return bad("Bad maxResults.");
    const ob = c.q.orderBy;
    if (ob !== undefined && !["created", "+created", "-created"].includes(ob))
      return bad("Bad orderBy.");
    const seen = list.filter((cm) => R.canViewComment(st, c.actor, cm));
    // As Jira's description has it: by the date of the comment, no other field.
    const sign = ob === "-created" ? -1 : 1;
    const ord = seen.toSorted(
      (one, other) =>
        sign * (parseMs(String(one.created)) - parseMs(String(other.created))),
    );
    const { slice, ...pg } = pageSlice(ord, c.q);
    return json("PageOfComments", { ...pg, comments: slice });
  }
  function delComment(i: Issue, list: Obj[], c: Call) {
    const idx = list.findIndex((cm) => cm.id === c.sub);
    const t = idx === -1 ? undefined : list[idx];
    if (!t || !R.canViewComment(st, c.actor, t)) return miss();
    const who = isRecord(t.author) ? t.author.accountId : "";
    const own =
      can(c.actor, "DELETE_OWN_COMMENTS", i) && who === c.actor.accountId;
    if (!can(c.actor, "DELETE_ALL_COMMENTS", i) && !own) return bad("Denied.");
    list.splice(idx, 1);
    return res0(204);
  }
  const comment = (c: Call) =>
    withVis(c, (i) => {
      const list = comments.get(i.id) ?? [];
      if (c.method === "GET") return listComments(list, c);
      if (c.method === "DELETE") return delComment(i, list, c);
      for (const k of Object.keys(c.q)) R.unmodeled(`POST /comment ?${k}`);
      const cv = checkComment(i, c.body, c.actor, 404);
      if (isR(cv)) return cv;
      const t = R.jiraTime(st.nowMs(), st.timeZone);
      const rec = buildComment(i, c.actor, cv, String(10_000 + seq + 1), t);
      const reply = json("Comment", rec, 201);
      storeComment(i, rec);
      return reply;
    });
  function putProp(i: Issue, bag: Bag, c: Call) {
    if (!can(c.actor, "EDIT_ISSUES", i)) return R.err(403, ["Denied."]);
    const ok = c.rawText.trim() && c.body !== undefined;
    if (
      !ok ||
      !R.propFits(c.sub, c.rawText) ||
      !R.propFits(c.sub, JSON.stringify(c.body))
    )
      return bad("Bad prop.");
    save({ ...i, indexedMs: st.nowMs() + st.searchLagMs }, true);
    const ex = bag.has(c.sub);
    bag.set(c.sub, c.body);
    properties.set(i.id, bag);
    return res0(ex ? 200 : 201);
  }
  const property = (c: Call) =>
    withVis(c, (i) => {
      const bag = properties.get(i.id) ?? new Map<string, unknown>();
      if (c.method === "PUT") return putProp(i, bag, c);
      if (c.method === "DELETE") {
        if (!can(c.actor, "EDIT_ISSUES", i) || !bag.has(c.sub)) return miss();
        save({ ...i, indexedMs: st.nowMs() + st.searchLagMs }, true);
        bag.delete(c.sub);
        return res0(204);
      }
      if (c.sub !== "")
        return bag.has(c.sub)
          ? json("EntityProperty", { key: c.sub, value: bag.get(c.sub) })
          : miss();
      const pre = `${env.url()}/rest/api/3/issue/${i.id}/properties`;
      const keys = [...bag.keys()].map((k) => ({
        key: k,
        self: `${pre}/${encodeURIComponent(k)}`,
      }));
      return json("PropertyKeys", { keys });
    });
  const linkTouches = (id: string, issueId: string) => {
    const rec = links.get(id);
    return Boolean(rec && (rec.inId === issueId || rec.outId === issueId));
  };
  function delLink(id: string, a: Actor) {
    const rec = links.get(id);
    const inI = rec ? issues.get(rec.inId) : undefined;
    const outI = rec ? issues.get(rec.outId) : undefined;
    const ok =
      inI && outI && R.canViewIssue(st, a, inI) && R.canViewIssue(st, a, outI);
    if (!ok) return miss();
    if (!can(a, "LINK_ISSUES", inI) && !can(a, "LINK_ISSUES", outI))
      return miss();
    links.delete(id);
    for (const i of [inI, outI])
      touch(i, { issuelinks: linksOf(i).filter((l) => l.id !== id) });
    return res0(204);
  }
  function attachLink(
    lt: LinkRec["type"],
    inI: Issue,
    outI: Issue,
    ent: R.ChangelogEntry,
  ) {
    const lid = `link-${nextId()}`;
    links.set(lid, { id: lid, type: lt, inId: inI.id, outId: outI.id });
    const ends = [
      [outI, "inwardIssue", inI],
      [inI, "outwardIssue", outI],
    ] as const;
    for (const [o, side, other] of ends) {
      const ref = {
        id: other.id,
        key: other.key,
        fields: { status: other.fields.status },
      };
      touch(o, {
        issuelinks: [...linksOf(o), { id: lid, type: lt, [side]: ref }],
      });
    }
    pushLog(outI.id, ent);
  }
  function linkTargets(b: Obj, a: Actor) {
    if (
      !isRecord(b.type) ||
      !isRecord(b.inwardIssue) ||
      !isRecord(b.outwardIssue)
    )
      return bad("Bad link.");
    R.onlyKeys(b.type, LINK_TYPE_KEYS, "POST /issueLink type");
    R.onlyKeys(b.inwardIssue, LINK_REF_KEYS, "POST /issueLink inwardIssue");
    R.onlyKeys(b.outwardIssue, LINK_REF_KEYS, "POST /issueLink outwardIssue");
    const tObj = b.type;
    const lt = R.LINK_TYPES.find(
      (t) => t.name === tObj.name || t.id === tObj.id,
    );
    const inI = vis(a, String(b.inwardIssue.id ?? b.inwardIssue.key ?? ""));
    const outI = vis(a, String(b.outwardIssue.id ?? b.outwardIssue.key ?? ""));
    return !lt || !inI || !outI || !can(a, "LINK_ISSUES", outI)
      ? miss()
      : { lt, inI, outI };
  }
  function addLink(c: Call) {
    if (!isRecord(c.body)) return bad("Bad link.");
    const tg = linkTargets(c.body, c.actor);
    if (isR(tg)) return tg;
    const { lt, inI, outI } = tg;
    const dup = [...links.values()].some(
      (l) => l.type.id === lt.id && l.inId === inI.id && l.outId === outI.id,
    );
    const cap = st.limits.linksPerIssue;
    const full =
      cap !== undefined && [inI, outI].some((i) => linksOf(i).length >= cap);
    if (!dup && full) return R.err(413, ["Limit."]);
    const cmB = c.body.comment;
    const cv =
      cmB !== undefined ? checkComment(inI, cmB, c.actor, 400) : undefined;
    if (isR(cv)) return cv;
    const now = st.nowMs();
    const cmRec = cv
      ? buildComment(
          inI,
          c.actor,
          cv,
          String(10_000 + seq + 1),
          R.jiraTime(now, st.timeZone),
        )
      : undefined;
    const linkEnt = !dup
      ? mkLog(
          c.actor,
          [
            {
              field: "Link",
              fieldId: "issuelinks",
              fieldtype: "jira",
              from: null,
              fromString: null,
              to: inI.key,
              toString: `This issue ${lt.inward} ${inI.key}`,
            },
          ],
          now,
        )
      : undefined;
    if (cmRec) storeComment(inI, cmRec);
    if (linkEnt) attachLink(lt, issues.get(inI.id) ?? inI, outI, linkEnt);
    return res0(201);
  }
  const link = (c: Call) => {
    if (!st.issueLinkingEnabled) return miss();
    return c.method === "DELETE" ? delLink(c.item, c.actor) : addLink(c);
  };
  const pMap = (ks: readonly string[], fn: (k: string) => boolean) => {
    const ent = (k: string) => ({
      key: k,
      name: k,
      type: R.G_PERMS.has(k) ? "GLOBAL" : "PROJECT",
      havePermission: fn(k),
    });
    const permissions = Object.fromEntries(ks.map((k) => [k, ent(k)]));
    return json("Permissions", { permissions });
  };
  function commentPerm(cid: string, raw: readonly string[], a: Actor) {
    if (raw.length !== 1 || raw[0] !== "BROWSE_PROJECTS")
      return bad("BROWSE_PROJECTS only.");
    for (const [iid, list] of comments) {
      const cm = list.find((x) => x.id === cid);
      if (!cm) continue;
      const i = issues.get(iid);
      return i && R.canViewIssue(st, a, i)
        ? pMap(raw, () => R.canViewComment(st, a, cm))
        : miss();
    }
    return miss();
  }
  function evalPerm(k: string, a: Actor, iCtx?: Issue, pid?: string) {
    if (R.G_PERMS.has(k)) return can(a, k);
    if (iCtx) return can(a, k, iCtx);
    if (!pid) return Object.keys(ps).some((id) => can(a, k, id));
    const anyI = [...issues.values()].some(
      (i) => i.projectId === pid && R.canViewIssue(st, a, i) && can(a, k, i),
    );
    return can(a, k, pid) || anyI;
  }
  function myPermissions(c: Call) {
    const raw = (c.q.permissions ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (raw.length === 0 || raw.some((k) => !R.ALL_PERMS.has(k)))
      return bad("Bad perms.");
    if (c.q.commentId !== undefined)
      return commentPerm(c.q.commentId, raw, c.actor);
    const iRef = c.q.issueId ?? c.q.issueKey;
    const iCtx = iRef !== undefined ? vis(c.actor, iRef) : undefined;
    if (iRef !== undefined && !iCtx) return miss();
    const pRef = c.q.projectId ?? c.q.projectKey;
    const pRow = pRef
      ? Object.entries(ps).find(([id, k]) => id === pRef || k === pRef)
      : undefined;
    if (
      pRef !== undefined &&
      (!pRow || !can(c.actor, "BROWSE_PROJECTS", pRow[0]))
    )
      return miss();
    const pid = iCtx?.projectId ?? pRow?.[0];
    return pMap(raw, (k) => evalPerm(k, c.actor, iCtx, pid));
  }
  const H: Readonly<Record<string, (c: Call) => Response>> = {
    mypermissions: myPermissions,
    issue: create,
    assignee: assign,
    transitions,
    changelog,
    comment,
    properties: property,
    issueLink: link,
  };
  const handle = (tail: string, c: Call) => {
    const k = tail.startsWith("issue/{")
      ? tail.split("/")[2]
      : tail.split("/")[0];
    return H[k ?? ""]?.(c);
  };
  return { linkTouches, edit, handle };
}
