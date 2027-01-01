// Scope: loopback stand-in for one Jira Cloud site beside GitHub and Linear.
// Refuses OpenAPI-disallowed requests and checks modeled replies; its clocks,
// faults, workflow and concurrency are test conditions, not real-site proof.
//
// What this stand-in does not prove:
// Gaps: ignored or unmodeled read query options (GET /issue?fields=-summary
// returns empty fields; fieldsByKeys, failFast, expand=renderedFields|names|
// transitions|renderedBody, sortByOpsBarAndStatus, skipRemoteOnlyCondition are
// ignored), changelog insertion order instead of sorting by created timestamp
// when a test clock runs backwards, projects that forbid unassigned issues
// (accountId: null is accepted unless a test beforeWrite hook refuses it),
// automatic 429/409 from write-rate counters or concurrent transitions (must be
// triggered by switches/hooks or checked via requests[].atMs), comment-list lag
// (only search and changelog can lag), transition screen defaults applied
// automatically for omitted fields (a real site may refuse with 400), workflow
// post-functions, custom validators, link-deletion history, conflicting link
// id/key refs, create-required fields sent only via update, stale direct-GET
// reads (direct GET is live), and JQL property predicates.
// Real-site open questions: exact status/body for missing write scope,
// ADD_COMMENTS, CREATE_ISSUES, property writes (body, UTF-8 byte counting),
// 409/429 races & Retry-After, error placement & preferFieldAssociatedErrors;
// exact Cloud ADF subset; search/property/direct-GET/changelog lag, caps,
// historyMetadata, link/object/TZ/clock/edit-transition rules; OAuth 3LO
// rotation/leeway/revocation; site screens, role limits, assignees & labels.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { isRecord } from "../../lib/record.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import * as R from "./hub-jira-rules.ts";
import { createWriteHandlers } from "./hub-jira-writes.ts";
import {
  openLinearHub,
  PICKUP_LABEL,
  REPO,
  REPO_ID,
} from "./hub-linear-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import openApi from "./jira-cloud-openapi.json";
import type { Atlassian } from "./jira-sign-in-fixture.ts";

export { jiraTime, type StandInStatus, status } from "./hub-jira-rules.ts";
export const CLOUD_ID = "11111111-2222-3333-4444-555555555555";
export const JIRA_INSTANCE = `jira.${CLOUD_ID}`;
export const JIRA_PARTITION = trackerPartition(JIRA_INSTANCE);
export const SITE = "https://example.atlassian.net";
export const PROJECT_ID = "10001";
export const OTHER_PROJECT_ID = "10002";
export const JIRA_TOKEN = "example-jira-access-token-001";
const [HOST, BASE, API, DAY] = [
  "api.atlassian.com",
  `/ex/jira/${CLOUD_ID}`,
  "/rest/api/3/",
  86_400_000,
];
const PROJECTS: R.SMap = { [PROJECT_ID]: "PROJ", [OTHER_PROJECT_ID]: "ELSE" };

export type StandInJiraIssue = {
  readonly id: string;
  readonly key: string;
  readonly projectId: string;
  readonly createdMs: number;
  readonly updatedMs: number;
  readonly indexedMs: number;
  readonly fields: Readonly<R.Obj>;
};
type Issue = StandInJiraIssue;
export const blockedBy = (
  id: string,
  key: string,
  cat: keyof typeof R.STATUSES = "new",
) => ({
  id: `link-${id}`,
  type: R.LINK_TYPES[0],
  inwardIssue: { id, key, fields: { status: R.status(cat) } },
});
export function jiraIssue(
  n: number,
  updatedMs: number,
  fields: Readonly<R.Obj> = {},
  rest?: Partial<Issue>,
): Issue {
  return {
    id: String(20_000 + n),
    key: `PROJ-${n}`,
    projectId: PROJECT_ID,
    createdMs: n,
    updatedMs,
    indexedMs: 0,
    fields: {
      summary: `Issue ${n}`,
      status: R.status("new"),
      resolution: null,
      resolutiondate: null,
      statuscategorychangedate: null,
      issuetype: { id: "10002", name: "Task", subtask: false },
      priority: { id: "3", name: "Medium" },
      labels: [PICKUP_LABEL],
      assignee: null,
      issuelinks: [],
      ...fields,
    },
    ...rest,
  };
}
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema({ $id: "jira", components: { schemas: openApi.schemas } });
function requireShape(schema: string, value: unknown) {
  const check = ajv.getSchema(`jira#/components/schemas/${schema}`);
  if (!check?.(value))
    throw new HubFixtureError(
      `not ${schema}: ${ajv.errorsText(check?.errors)}`,
    );
}
const F_SCHEMAS =
  "status:StatusDetails priority:Priority assignee:UserDetails issuetype:IssueTypeDetails resolution:Resolution"
    .split(" ")
    .map((s) => s.split(":") as [string, string]);
function requireFields(fields: Readonly<R.Obj>) {
  for (const [f, s] of F_SCHEMAS) if (fields[f]) requireShape(s, fields[f]);
  for (const l of (fields.issuelinks as object[] | undefined) ?? [])
    requireShape("IssueLink", { outwardIssue: {}, inwardIssue: {}, ...l });
}
type JiraPath = keyof typeof openApi.paths;
type StandInPath =
  | JiraPath
  | "/oauth/token"
  | "/oauth/token/accessible-resources";
type OpenApiOp = {
  parameters: readonly { name: string; in: string; type: string }[];
  request?: string;
};
const ROUTES = (Object.keys(openApi.paths) as JiraPath[]).map(
  (n) => [n.slice(API.length).split("/"), n] as const,
);
function matchRoute(segs: readonly string[], parts: readonly string[]) {
  if (segs.length !== parts.length) return undefined;
  const caps: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i] ?? "";
    const p = parts[i] ?? "";
    if (s.startsWith("{") && s.endsWith("}")) {
      if (!p) return undefined;
      caps.push(p);
    } else if (s !== p) return undefined;
  }
  return caps;
}
function described(url: URL, method: string) {
  const path = url.pathname.slice(BASE.length);
  if (!path.startsWith(API)) throw new HubFixtureError(`no route ${path}`);
  const parts = path.slice(API.length).split("/");
  for (const [segs, name] of ROUTES) {
    const caps = matchRoute(segs, parts);
    if (!caps) continue;
    const op = (openApi.paths[name] as Record<string, OpenApiOp>)[method];
    if (!op) throw new HubFixtureError(`no ${method} ${path}`);
    for (const [k, v] of url.searchParams) {
      const p = op.parameters.find((o) => o.name === k && o.in === "query");
      if (!p || (p.type === "integer" && !/^\d+$/.test(v)))
        throw new HubFixtureError(`bad param ${k}`);
    }
    const [item, subItem] = [
      decodeURIComponent(caps[0] ?? ""),
      decodeURIComponent(caps[1] ?? ""),
    ];
    return { name, op, item, subItem };
  }
  throw new HubFixtureError(`no route ${path}`);
}
export type JiraRequest = {
  readonly order: number;
  readonly method: string;
  readonly path: StandInPath;
  readonly rawPath: string;
  readonly item: string;
  readonly query: R.SMap;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
  readonly atMs: number;
};
const isJsonMediaType = (ct: string | null) =>
  ct !== null &&
  ct.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
const searchedMs = (s: string, tz: string) =>
  Temporal.PlainDateTime.from(s.replace(" ", "T")).toZonedDateTime(tz, {
    disambiguation: "later",
  }).epochMilliseconds;
const cmpKey = (a: string, b: string) => {
  const [[ap = "", an = "0"], [bp = "", bn = "0"]] = [
    a.split("-"),
    b.split("-"),
  ];
  return ap.localeCompare(bp) || Number(an) - Number(bn);
};
function condition(
  text: string,
  tz: string,
  now: number,
): (i: Issue) => boolean {
  const g = (r: RegExp) => r.exec(text)?.[1];
  const proj = g(/^project = (\d+)$/);
  if (proj) return (i) => i.projectId === proj;
  if (text === "statusCategory != Done")
    return ({ fields }) =>
      (fields.status as R.StandInStatus).statusCategory.key !== "done";
  const lbl = g(/^labels = "([^"\\]+)"$/);
  if (lbl) return ({ fields }) => (fields.labels as string[]).includes(lbl);
  const since = g(/^updated >= "(\d{4}-\d\d-\d\d \d\d:\d\d)"$/);
  if (since) {
    const ms = searchedMs(since, tz);
    return ({ updatedMs }) => updatedMs >= ms;
  }
  const days = g(/^updated >= "-(\d+)d"$/);
  if (days) return ({ updatedMs }) => updatedMs >= now - Number(days) * DAY;
  const either = /^\((.+) OR (.+)\)$/.exec(text)?.slice(1);
  if (either) {
    const each = either.map((o) => condition(o, tz, now));
    return (i) => each.some((h) => h(i));
  }
  throw new HubFixtureError(`bad JQL: ${text}`);
}
type MaybeRes = Response | undefined | Promise<Response | undefined>;
type Override = (r: JiraRequest) => MaybeRes;
type WriteHook = (
  r: JiraRequest,
) => "kill" | Response | undefined | Promise<"kill" | Response | undefined>;
type RateLimit = {
  readonly retryAfterSec?: number;
  readonly retryAfter?: string | null;
} & (
  | { readonly reason?: "jira-quota-global-based" | "jira-quota-tenant-based" }
  | {
      readonly reason: "jira-burst-based";
      readonly path: JiraPath;
      readonly method: string;
    }
  | { readonly reason: "jira-per-issue-on-write"; readonly issue: string }
);
function parseJson(raw: string) {
  if (!raw.trim()) return { ok: true, value: undefined as unknown };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (e) {
    return { ok: false, value: String(e) };
  }
}
function rateLimitReply(rl: RateLimit, nowMs: number) {
  const reset = Temporal.Instant.fromEpochMilliseconds(
    nowMs + (rl.retryAfterSec ?? 0) * 1_000,
  ).toString();
  const sec =
    rl.retryAfterSec !== undefined ? String(rl.retryAfterSec) : undefined;
  const ra = rl.retryAfter === null ? undefined : (rl.retryAfter ?? sec);
  const headers = {
    "RateLimit-Reason": rl.reason ?? "jira-quota-tenant-based",
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": reset,
    ...(ra !== undefined ? { "Retry-After": ra } : {}),
  };
  return new Response(null, { status: 429, headers });
}
const csv = (url: URL, k: string) =>
  url.searchParams
    .getAll(k)
    .flatMap((v) => v.split(","))
    .filter(Boolean);
function parseSearch(c: R.WriteCall, url: URL) {
  if (c.method === "GET") {
    const rec = csv(url, "reconcileIssues");
    if (rec.some((v) => !/^\d+$/.test(v)))
      return R.err(400, ["Bad reconcileIssues."]);
    const max = c.q.maxResults ? Number(c.q.maxResults) : undefined;
    const fields = (c.q.fields ?? "id").split(",");
    return {
      jql: c.q.jql ?? "",
      next: c.q.nextPageToken,
      max,
      fields,
      rec,
      props: csv(url, "properties"),
    };
  }
  const b = c.body;
  if (!isRecord(b)) return R.err(400, ["Body required."]);
  const rec = Array.isArray(b.reconcileIssues) ? b.reconcileIssues : [];
  if (rec.some((v) => typeof v !== "number" || !Number.isInteger(v)))
    return R.err(400, ["Bad reconcileIssues."]);
  const jql = typeof b.jql === "string" ? b.jql : "";
  const next =
    typeof b.nextPageToken === "string" ? b.nextPageToken : undefined;
  const max = typeof b.maxResults === "number" ? b.maxResults : undefined;
  const fields = Array.isArray(b.fields) ? (b.fields as string[]) : ["id"];
  const props = Array.isArray(b.properties)
    ? b.properties.map(String).filter(Boolean)
    : [];
  return { jql, next, max, fields, rec: rec.map(String), props };
}
type PropBag = Map<string, unknown>;
type IndexedSnap = {
  readonly issue: Issue;
  readonly props: ReadonlyMap<string, unknown> | undefined;
};
const sortSnaps = (xs: IndexedSnap[], newest: boolean) =>
  xs.sort((a, b) =>
    newest
      ? b.issue.updatedMs - a.issue.updatedMs ||
        cmpKey(b.issue.key, a.issue.key)
      : a.issue.createdMs - b.issue.createdMs ||
        cmpKey(a.issue.key, b.issue.key),
  );
function filterProps(
  bag: ReadonlyMap<string, unknown> | undefined,
  names: readonly string[],
) {
  if (!bag || names.length === 0) return undefined;
  const [all, ex, want] = [
    names.includes("*all"),
    new Set<string>(),
    new Set<string>(),
  ];
  for (const n of names) {
    if (n.startsWith("-")) ex.add(n.slice(1));
    else if (n !== "*all") want.add(n);
  }
  return Object.fromEntries(
    [...bag].filter(([k]) => !ex.has(k) && (all || want.has(k))),
  );
}
function parseJql(jql: string, tz: string, now: number) {
  const [where = "", orderBy] = jql.split(" ORDER BY ");
  if (!where.trim()) return R.err(400, ["Bounded JQL required."]);
  const conds = where
    .trim()
    .split(" AND ")
    .map((t) => condition(t, tz, now));
  const newest =
    (orderBy ?? "updated DESC, key DESC") === "updated DESC, key DESC";
  if (!newest && orderBy !== "created ASC, key ASC")
    throw new HubFixtureError(`bad sort: ${orderBy}`);
  return { conds, newest };
}
function checkReqShape(name: JiraPath, op: OpenApiOp, val: unknown) {
  if (!op.request || val === undefined) return;
  const isNull =
    name === "/rest/api/3/issue/{issueIdOrKey}/assignee" &&
    isRecord(val) &&
    val.accountId === null;
  requireShape(op.request, isNull ? { ...val, accountId: "" } : val);
}

type Flag = boolean | ((r: JiraRequest) => boolean);
export function startStandInJira(
  options: { pageSize?: number; writable?: boolean; auth?: Atlassian } = {},
) {
  if (
    options.pageSize !== undefined &&
    (!Number.isInteger(options.pageSize) || options.pageSize < 1)
  )
    throw new HubFixtureError("pageSize must be a positive integer");
  const issues = new Map<string, Issue>();
  const properties = new Map<string, PropBag>();
  const stale = new Map<string, IndexedSnap>();
  const logs = new Map<string, R.ChangelogEntry[]>();
  const tokens = new Map<
    string,
    { start: number; jql: string; recKey: string }
  >();
  const [requests, faults]: [JiraRequest[], string[]] = [[], []];
  let [cSeq, tSeq, order, serverUrl] = [0, 0, 0, ""];
  const state: R.WriteState & {
    token: string;
    override?: Override | undefined;
    rateLimit?: RateLimit | undefined;
    conflict: Flag;
    configError: Flag;
    beforeWrite?: WriteHook | undefined;
    afterWrite?: WriteHook | undefined;
  } = {
    ...R.defaultWriteState(),
    token: JIRA_TOKEN,
    conflict: false,
    configError: false,
  };

  function saveIssue(i: Issue, fromWrite: boolean) {
    const prev = issues.get(i.id);
    if (fromWrite && state.searchLagMs > 0) {
      if (prev && prev.indexedMs <= state.nowMs()) {
        const p = properties.get(i.id);
        stale.set(i.id, { issue: prev, props: p ? new Map(p) : undefined });
      }
    } else stale.delete(i.id);
    issues.set(i.id, i);
  }
  function buildLog(
    author: R.JiraActor | null | undefined,
    items: readonly R.ChangeItem[],
    now = state.nowMs(),
    visAt = now + state.historyLagMs,
  ): R.ChangelogEntry {
    return {
      id: String(30_000 + cSeq + 1),
      ...(author ? { author } : {}),
      created: R.jiraTime(now, state.timeZone),
      visibleAtMs: visAt,
      items,
    };
  }
  function pushLog(id: string, ent: R.ChangelogEntry) {
    cSeq++;
    const list = logs.get(id) ?? [];
    list.push(ent);
    logs.set(id, list);
  }
  function recordChange(
    id: string,
    author: R.JiraActor | null | undefined,
    items: readonly R.ChangeItem[],
    visAt = state.nowMs() + state.historyLagMs,
  ) {
    pushLog(id, buildLog(author, items, state.nowMs(), visAt));
  }
  function liveLinkSide(side: unknown) {
    if (!isRecord(side) || typeof side.id !== "string") return side;
    const live = issues.get(side.id);
    if (!live) return side;
    const f = isRecord(side.fields) ? side.fields : {};
    return { ...side, fields: { ...f, status: live.fields.status } };
  }
  function liveLinks(raw: unknown) {
    if (!Array.isArray(raw)) return raw;
    return raw.map((l) =>
      isRecord(l)
        ? {
            ...l,
            ...("inwardIssue" in l
              ? { inwardIssue: liveLinkSide(l.inwardIssue) }
              : {}),
            ...("outwardIssue" in l
              ? { outwardIssue: liveLinkSide(l.outwardIssue) }
              : {}),
          }
        : l,
    );
  }
  type SList = readonly string[];
  function shown(
    i: Issue,
    names: SList | undefined,
    expand: string | undefined,
    props: SList | undefined,
    propBag: ReadonlyMap<string, unknown> | undefined,
    extraLog?: R.ChangelogEntry,
  ) {
    const project = { id: i.projectId, key: i.key.split("-")[0] };
    const updated = R.jiraTime(i.updatedMs, state.timeZone);
    const issuelinks =
      "issuelinks" in i.fields ? liveLinks(i.fields.issuelinks) : undefined;
    const all: R.Obj = {
      ...i.fields,
      ...(issuelinks !== undefined ? { issuelinks } : {}),
      project,
      updated,
    };
    const allF =
      !names || names.includes("*all") || names.includes("*navigable");
    const fields = allF
      ? all
      : Object.fromEntries(
          Object.entries(all).filter(([k]) => names.includes(k)),
        );
    requireFields(fields);
    const out: R.Obj =
      names?.join() === "id" ? { id: i.id } : { id: i.id, key: i.key, fields };
    const pv = props ? filterProps(propBag, props) : undefined;
    if (pv !== undefined) out.properties = pv;
    if ((expand ?? "").split(",").includes("changelog")) {
      const base = logs.get(i.id) ?? [];
      const allLogs = extraLog ? [...base, extraLog] : base;
      const vis = allLogs
        .filter((e) => e.visibleAtMs <= state.nowMs())
        .map(({ visibleAtMs: _, ...rest }) => rest)
        .reverse();
      const cap = Math.max(0, state.expandChangelogLimit);
      const maxResults = Math.min(cap, vis.length);
      out.changelog = {
        startAt: 0,
        maxResults,
        total: vis.length,
        histories: vis.slice(0, cap),
      };
    }
    return out;
  }
  function issueReply(
    i: Issue,
    names?: SList,
    expand?: string,
    props?: SList,
    propBag: ReadonlyMap<string, unknown> | undefined = properties.get(i.id),
    extraLog?: R.ChangelogEntry,
  ) {
    const bean = shown(i, names, expand, props, propBag, extraLog);
    const ch = bean.changelog;
    const hs =
      isRecord(ch) && Array.isArray(ch.histories)
        ? R.normLog(ch.histories as readonly R.ChangelogEntry[])
        : undefined;
    const chk = hs
      ? { ...bean, changelog: { ...(ch as R.Obj), histories: hs } }
      : bean;
    requireShape("IssueBean", chk);
    return Response.json(bean);
  }
  const writes = createWriteHandlers({
    url: () => `${serverUrl.replace(/\/$/, "")}${BASE}`,
    ps: PROJECTS,
    issues,
    properties,
    logs,
    pageSize: options.pageSize,
    st: state,
    mk: jiraIssue,
    save: saveIssue,
    mkLog: buildLog,
    pushLog,
    chk: requireShape,
    reply: issueReply,
  });
  function visibleIndexed(
    a: R.JiraActor,
    rec: ReadonlySet<string>,
    now: number,
  ) {
    const out: IndexedSnap[] = [];
    for (const i of issues.values()) {
      const fresh = rec.has(i.id) || i.indexedMs <= now;
      if (i.indexedMs <= now) stale.delete(i.id);
      const chosen = fresh
        ? { issue: i, props: properties.get(i.id) }
        : stale.get(i.id);
      if (chosen && R.canViewIssue(state, a, chosen.issue)) out.push(chosen);
    }
    return out;
  }
  function checkSearchBounds(p: {
    max: number | undefined;
    rec: readonly string[];
    props: readonly string[];
  }) {
    if (p.max !== undefined && (!Number.isInteger(p.max) || p.max < 1))
      return R.err(400, ["Bad maxResults."]);
    if (p.rec.length > 50 || p.props.length > 5) return R.err(400, ["Limit."]);
    return undefined;
  }
  function handleSearch(c: R.WriteCall, url: URL): Response {
    const p = parseSearch(c, url);
    if (p instanceof Response) return p;
    const boundErr = checkSearchBounds(p);
    if (boundErr) return boundErr;
    const parsed = parseJql(p.jql, state.timeZone, state.nowMs());
    if (parsed instanceof Response) return parsed;
    const rec = new Set(p.rec);
    const recKey = [...rec].sort((a, b) => a.localeCompare(b)).join(",");
    const tok = p.next !== undefined ? tokens.get(p.next) : undefined;
    if (
      p.next !== undefined &&
      (!tok || tok.jql !== p.jql || tok.recKey !== recKey)
    )
      return R.err(400, ["Bad token."]);
    const start = tok?.start ?? 0;
    const matched = visibleIndexed(c.actor, rec, state.nowMs()).filter((s) =>
      parsed.conds.every((h) => h(s.issue)),
    );
    const found = sortSnaps(matched, parsed.newest);
    const end = start + Math.min(options.pageSize ?? 50, p.max ?? 50);
    const nextPageToken = end >= found.length ? undefined : `tok-${++tSeq}`;
    if (nextPageToken)
      tokens.set(nextPageToken, { start: end, jql: p.jql, recKey });
    const pArg = p.props.length ? p.props : undefined;
    const rows = found
      .slice(start, end)
      .map((s) => shown(s.issue, p.fields, undefined, pArg, s.props));
    const reply = {
      issues: rows,
      isLast: !nextPageToken,
      ...(nextPageToken ? { nextPageToken } : {}),
    };
    requireShape("SearchAndReconcileResults", reply);
    return Response.json(reply);
  }
  function authenticate(auth: string | null, writing: boolean) {
    if (!options.auth)
      return auth === `Bearer ${state.token}`
        ? R.DEFAULT_ACTOR
        : R.err(401, ["Unauthorized."]);
    const info = options.auth.bearer(auth);
    if (!info) return R.err(401, ["Invalid token."]);
    const hasW = (info.scopes as readonly string[]).includes("write:jira-work");
    if (writing && !hasW)
      return Response.json(
        { code: 401, message: "Unauthorized; scope does not match" },
        { status: 401 },
      );
    const ex = state.knownUsers.get(info.accountId);
    if (ex) return ex;
    const fresh: R.JiraActor = {
      accountId: info.accountId,
      displayName: "Jig Hub",
      accountType: "atlassian",
      active: true,
    };
    state.knownUsers.set(info.accountId, fresh);
    return fresh;
  }
  function dispatch(name: JiraPath, c: R.WriteCall, url: URL): Response {
    const tail = name.slice(API.length);
    const handled = writes.handle(tail, c);
    if (handled) return handled;
    if (tail === "search/jql") return handleSearch(c, url);
    if (tail === "myself") {
      const me = { ...c.actor, timeZone: state.timeZone };
      requireShape("User", me);
      return Response.json(me);
    }
    if (tail === "project/{projectIdOrKey}") {
      const key = PROJECTS[c.item];
      if (!key) return R.err(404, ["Not found"]);
      requireShape("Project", { id: c.item, key });
      return Response.json({ id: c.item, key });
    }
    if (c.method === "PUT") return writes.edit(c);
    const i = R.findIssue(issues, c.item);
    if (!i || !R.canViewIssue(state, c.actor, i))
      return R.err(404, ["Not found"]);
    const ps = c.q.properties?.split(",").filter(Boolean);
    return issueReply(i, c.q.fields?.split(","), c.q.expand, ps);
  }
  function logReq(
    raw: Request,
    url: URL,
    path: StandInPath,
    item: string,
    body: unknown,
  ) {
    const query = Object.fromEntries(url.searchParams);
    const authorization = raw.headers.get("authorization");
    const contentType = raw.headers.get("content-type");
    const req: JiraRequest = {
      order: ++order,
      method: raw.method,
      path,
      rawPath: url.pathname,
      item,
      query,
      authorization,
      contentType,
      body,
      atMs: state.nowMs(),
    };
    requests.push(req);
    return req;
  }
  const runHook = async (h: WriteHook | undefined, r: JiraRequest) => {
    const out = await h?.(r);
    return out === "kill" ? R.dropped() : out;
  };
  function writesTarget(r: JiraRequest, target: Issue) {
    if (r.path.startsWith("/rest/api/3/issue/{"))
      return target === R.findIssue(issues, r.item);
    if (r.path === "/rest/api/3/issueLink" && isRecord(r.body)) {
      const ref = (v: unknown) =>
        isRecord(v)
          ? R.findIssue(issues, String(v.id ?? v.key ?? ""))
          : undefined;
      return (
        ref(r.body.inwardIssue) === target ||
        ref(r.body.outwardIssue) === target
      );
    }
    if (r.path === "/rest/api/3/issueLink/{linkId}")
      return writes.linkTouches(r.item, target.id);
    return false;
  }
  function limited(r: JiraRequest, writing: boolean) {
    const limit = state.rateLimit;
    if (!limit) return undefined;
    if (
      limit.reason === "jira-burst-based" &&
      (limit.path !== r.path || limit.method !== r.method)
    )
      return undefined;
    if (limit.reason === "jira-per-issue-on-write") {
      if (!writing) return undefined;
      const target = R.findIssue(issues, limit.issue);
      if (!target || !writesTarget(r, target)) return undefined;
    }
    return rateLimitReply(limit, state.nowMs());
  }
  async function preDispatch(r: JiraRequest, writing: boolean, ok: boolean) {
    const actor = authenticate(r.authorization, writing);
    if (actor instanceof Response) return actor;
    const ov = await state.override?.(r);
    if (ov) return ov;
    const limit = limited(r, writing);
    if (limit) return limit;
    if (!ok) return R.err(400, ["Malformed JSON."]);
    return (writing ? await runHook(state.beforeWrite, r) : undefined) ?? actor;
  }
  async function handleOAuth(raw: Request, url: URL) {
    if (!options.auth) return undefined;
    const p = url.pathname;
    const tok = p === "/oauth/token" || p === "/auth.atlassian.com/oauth/token";
    if (!tok && p !== "/oauth/token/accessible-resources") return undefined;
    const rawText = raw.method === "POST" ? await raw.text() : "";
    const parsed = parseJson(rawText);
    const lp: StandInPath = tok
      ? "/oauth/token"
      : "/oauth/token/accessible-resources";
    const req = logReq(raw, url, lp, "", parsed.ok ? parsed.value : rawText);
    if (raw.method === "POST" && !isJsonMediaType(req.contentType))
      throw new R.MediaTypeError(req.contentType);
    const dst = tok ? "/auth.atlassian.com/oauth/token" : p;
    const init = {
      method: raw.method,
      headers: raw.headers,
      ...(raw.method === "POST" ? { body: rawText } : {}),
    };
    return options.auth.answer(
      new Request(`${url.origin}${dst}${url.search}`, init),
    );
  }
  async function handleApi(raw: Request, url: URL) {
    if (!url.pathname.startsWith(`${BASE}/`)) return R.err(404, ["Not found"]);
    if (!options.writable && raw.method !== "GET")
      throw new HubFixtureError(`read-only: ${raw.method}`);
    const { name, op, item, subItem } = described(url, raw.method);
    const takesBody = raw.method === "POST" || raw.method === "PUT";
    const rawText = takesBody ? await raw.text() : "";
    const parsed = parseJson(rawText);
    const req = logReq(
      raw,
      url,
      name,
      item,
      parsed.ok ? parsed.value : rawText,
    );
    if (takesBody && !isJsonMediaType(req.contentType))
      throw new R.MediaTypeError(req.contentType);
    const writing =
      raw.method !== "GET" &&
      !(raw.method === "POST" && name === "/rest/api/3/search/jql");
    const actor = await preDispatch(req, writing, parsed.ok);
    if (actor instanceof Response) return actor;
    checkReqShape(name, op, parsed.value);
    const flag = (f: Flag) => (typeof f === "function" ? f(req) : f);
    const call: R.WriteCall = {
      method: raw.method,
      item,
      sub: subItem,
      q: req.query,
      rawText,
      body: parsed.value,
      actor,
      conflict: flag(state.conflict),
      configError: flag(state.configError),
    };
    const res = dispatch(name, call, url);
    const okW = writing && res.status >= 200 && res.status < 300;
    return okW ? ((await runHook(state.afterWrite, req)) ?? res) : res;
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(raw) {
      try {
        const url = new URL(raw.url);
        return (await handleOAuth(raw, url)) ?? (await handleApi(raw, url));
      } catch (e) {
        faults.push(String(e));
        if (e instanceof R.UnmodeledError) return R.err(501, [e.message]);
        if (e instanceof R.MediaTypeError) return R.err(415, [e.message]);
        return R.err(400, ["Bad request"]);
      }
    },
  });
  serverUrl = server.url.href;
  const ADA: R.JiraActor = {
    accountId: "person-1",
    displayName: "Ada",
    accountType: "atlassian",
    active: true,
  };
  return {
    url: server.url.href,
    /** Answers without a connection. */
    answer: (request: Request) => server.fetch(request),
    issues,
    requests,
    faults,
    takeFaults() {
      return faults.splice(0);
    },
    state,
    put(...changed: readonly Issue[]) {
      for (const i of changed) saveIssue(i, false);
    },
    change(
      idOrKey: string,
      fields: Readonly<R.Obj>,
      ...rest: [
        actor?: R.JiraActor | null,
        opts?: { readonly visibleAtMs?: number },
      ]
    ) {
      const actor = rest.length > 0 ? rest[0] : ADA;
      const opts = rest[1] ?? {};
      const i = R.findIssue(issues, idOrKey);
      if (!i) throw new HubFixtureError(`no such issue: ${idOrKey}`);
      const items = R.fieldChanges(i.fields, fields, state.customFields);
      const now = state.nowMs();
      const next = {
        ...i,
        updatedMs: now,
        indexedMs: now + state.searchLagMs,
        fields: { ...i.fields, ...fields },
      };
      saveIssue(next, true);
      if (items.length > 0) recordChange(i.id, actor, items, opts.visibleAtMs);
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
      if (faults.length > 0)
        throw new HubFixtureError(
          `unnoticed stand-in Jira fault(s) (consume expected ones with takeFaults()): ${faults.join("; ")}`,
        );
    },
  };
}
export const jiraConfig = (
  tokenFile: string,
  { callsPerHour = 5_000, hasTwoProjects = false } = {},
) => ({
  tokenFile,
  callsPerHour,
  cloudId: CLOUD_ID,
  site: SITE,
  projects: {
    [PROJECT_ID]: { key: "PROJ", repositoryId: REPO_ID },
    ...(hasTwoProjects
      ? { [OTHER_PROJECT_ID]: { key: "ELSE", repositoryId: REPO_ID } }
      : {}),
  },
  pickupLabel: PICKUP_LABEL,
});
export async function openJiraHub(
  options: {
    pageSize?: number;
    writable?: boolean;
    hasToken?: boolean;
    callsPerHour?: number;
    hasTwoProjects?: boolean;
    tokenFile?: string;
  } = {},
) {
  const jira = startStandInJira(options);
  let jiraTokenFile = "";
  const env = await openLinearHub({
    beside: {
      host: HOST,
      url: jira.url,
      sources(cwd) {
        jiraTokenFile = options.tokenFile ?? join(cwd, "jira-token");
        if (options.hasToken !== false && options.tokenFile === undefined)
          writeFileSync(jiraTokenFile, `${JIRA_TOKEN}\n`, { mode: 0o600 });
        return { jira: jiraConfig(jiraTokenFile, options) };
      },
    },
  });
  jira.state.nowMs = env.clock.wallMs;
  await env.hub.hub.addPartition(JIRA_PARTITION);
  await env.intake.bindings.bind(PROJECT_ID, "operator", REPO);
  if (options.hasTwoProjects)
    await env.intake.bindings.bind(OTHER_PROJECT_ID, "operator", REPO);
  return Object.assign(env, {
    jira,
    jiraTokenFile,
    async [Symbol.asyncDispose]() {
      try {
        await jira[Symbol.asyncDispose]();
      } finally {
        await env.close();
      }
    },
  });
}
