// Scope: tests of the writable Jira Cloud stand-in against Atlassian's public
// REST v3 rules, switches (lag, errors, rotating tokens, rights, races, kills),
// and isolation from product files.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as F from "./hub-jira-fixture.ts";
import type { ChangeItem, StandInTransition as Tr } from "./hub-jira-rules.ts";
import * as A from "./jira-sign-in-fixture.ts";

const { JIRA_TOKEN: TOK, PROJECT_ID: PID, OTHER_PROJECT_ID: ALT } = F;
const { jiraIssue: mk, startStandInJira: start, status: st } = F;
const ROOT = resolve(import.meta.dir, "../..");
const BASE = `/ex/jira/${F.CLOUD_ID}/rest/api/3`;
const P1 = "/issue/PROJ-1";
const P2 = "/issue/PROJ-2";
const S = "/search/jql";
const T0 = 1_760_000_000_000;
const doc = (content: unknown[]) => ({ type: "doc", version: 1, content });
const para = (...content: unknown[]) => doc([{ type: "paragraph", content }]);
const tx = (text: string, marks?: Obj[]) =>
  marks ? { type: "text", text, marks } : { type: "text", text };
const adf = (t: string) => para(tx(t));
const f = (fields: Obj) => ({ fields });
const u = (update: Obj) => ({ update });
const P_ID = { id: PID };
const TASK = { project: P_ID, issuetype: { name: "Task" }, summary: "F" };
const ln = (i: string, o: string, name = "Blocks", comment?: Obj) => ({
  type: { name },
  inwardIssue: { key: i },
  outwardIssue: { key: o },
  ...(comment ? { comment } : {}),
});
const LINK = ln("PROJ-1", "PROJ-2");
const act = (
  id: string,
  name: string,
  t: "atlassian" | "app" = "atlassian",
  active = true,
) => ({ accountId: id, displayName: name, accountType: t, active });
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);

type StandIn = ReturnType<typeof start>;
type Obj = Record<string, unknown>;
type H = {
  author: { accountId: string; accountType: string };
  created: string;
  items: ChangeItem[];
};
type D = {
  id: string;
  key: string;
  error?: string;
  errorMessages?: string[];
  errors: Obj;
  access_token: string;
  refresh_token: string;
  maxResults: number;
  isLast: boolean;
  nextPage?: string;
  nextPageToken?: string;
  properties?: Obj;
  visibility: Obj;
  transition?: { status: number };
  fields: {
    status: { name: string };
    resolution: Obj;
    labels: string[];
    issuelinks: { id: string }[];
    [k: string]: unknown;
  };
  changelog: { total: number; histories: H[] };
  transitions: { id: string; isAvailable?: boolean; fields?: Obj }[];
  comments: { id: string; body: Obj }[];
  values: H[];
  issues: { id: string; key?: string; fields?: Obj; properties?: Obj }[];
  permissions: Record<string, { havePermission: boolean }>;
};
type Row = readonly [string, number] | readonly [string, unknown, number];

async function req(
  j: StandIn,
  mp: string,
  body?: unknown,
  tok: string | null = TOK,
  raw?: string,
) {
  const [method = "GET", path = ""] = mp.split(" ");
  const headers: Record<string, string> = { connection: "close" };
  if (tok !== null) headers.authorization = `Bearer ${tok}`;
  const sent = raw ?? (body !== undefined ? JSON.stringify(body) : undefined);
  if (sent !== undefined) headers["content-type"] = "application/json";
  const p = path.startsWith("/oauth/") ? path : `${BASE}${path}`;
  const init =
    sent !== undefined ? { method, headers, body: sent } : { method, headers };
  const res = await fetch(new URL(p, j.url), init);
  const text = await res.text();
  const data = (text.startsWith("{") ? JSON.parse(text) : {}) as D;
  return { status: res.status, headers: res.headers, text, data };
}
function open(opts?: Parameters<typeof start>[0]) {
  const j = start({ writable: true, ...opts });
  let now = T0;
  j.state.nowMs = () => now;
  const r = (mp: string, b?: unknown, t: string | null = TOK, raw?: string) =>
    req(j, mp, b, t, raw);
  const s = (mp: string, b?: unknown, t: string | null = TOK) =>
    r(mp, b, t).then((x) => x.status);
  const d = (mp: string, b?: unknown, t: string | null = TOK) =>
    r(mp, b, t).then((x) => x.data);
  const g = (p: string, t: string | null = TOK) => d(`GET ${p}`, undefined, t);
  const go = async (rows: readonly Row[], t: string | null = TOK) => {
    const [got, want]: [number[], number[]] = [[], []];
    for (const x of rows) {
      got.push(await s(x[0], x.length === 3 ? x[1] : undefined, t));
      want.push(x.length === 3 ? x[2] : x[1]);
    }
    eq(got, want);
  };
  const all = (mp: string, bs: readonly unknown[], code = 400) =>
    go(bs.map((b) => [mp, b, code] as const));
  const tick = (ms: number) => {
    now += ms;
  };
  const dispose = async () => {
    await j[Symbol.asyncDispose]();
    eq(j.faults, []);
  };
  return {
    j,
    st: j.state,
    r,
    s,
    d,
    g,
    go,
    all,
    tick,
    [Symbol.asyncDispose]: dispose,
  };
}
type C = ReturnType<typeof open>;
function authCode(
  c: C,
  auth: A.Atlassian,
  app: "read" | "write",
  acc = A.HUB_ACCOUNT,
) {
  const { id: client_id, secret: client_secret } = auth.clients[app];
  const body = {
    grant_type: "authorization_code",
    client_id,
    client_secret,
    code: auth.agree(app, acc),
    redirect_uri: A.CALLBACK,
  };
  return c.d("POST /oauth/token", body, null);
}
const tokFor = (
  c: C,
  auth: A.Atlassian,
  app: "read" | "write",
  acc = A.HUB_ACCOUNT,
) => authCode(c, auth, app, acc).then((x) => x.access_token);

test("default stand-in refuses non-GET writes for reader tests", async () => {
  await using j = start();
  j.put(mk(1, 1_000));
  const r = await req(j, `PUT ${P1}/assignee`, { accountId: "a" });
  eq([r.status, j.takeFaults().length], [400, 1]);
});

test("transitions: values, allowedValues, ops, defaults, conditions, 413", async () => {
  await using c = open();
  c.j.put(mk(1, T0), mk(2, T0, { status: st("indeterminate") }));
  const [t1, t2] = [`${P1}/transitions`, `${P2}/transitions`];
  const done = { id: "10000", name: "Done" };
  const tr = (id: string, ex?: Obj) => ({ transition: { id }, ...ex });
  const r31 = (ex?: Obj) => tr("31", ex);
  eq((await c.g(t1)).transitions[0]?.fields, undefined);
  eq((await c.g(`${t1}?transitionId=31`)).transitions, []);
  eq(await c.s(`POST ${t1}`, tr("31")), 400);
  eq(await c.s(`POST ${t1}`, tr("21")), 204);
  const g1 = await c.g(`${t1}?expand=transitions.fields`);
  eq(
    (g1.transitions.find((t) => t.id === "31")?.fields?.resolution as Obj)
      ?.required,
    true,
  );
  await c.all(`POST ${t1}`, [
    r31(),
    r31(f({ resolution: null })),
    r31(f({ resolution: { id: "99" } })),
    r31(f({ resolution: done, summary: "x" })),
    r31({ ...f({ resolution: done }), ...u({ resolution: [] }) }),
    r31(u({ resolution: [{ add: done }] })),
  ]);
  const ok31 = r31(u({ resolution: [{ set: { id: "10000" } }] }));
  eq(await c.s(`POST ${t1}`, ok31), 204);
  const f1 = (await c.g(P1)).fields;
  eq([f1.status.name, f1.resolution.name], ["Done", "Done"]);
  const fm = (key: string, ex: Obj) => ({
    key,
    name: key,
    required: true,
    operations: ["set"],
    ...ex,
  });
  const tOf = (
    id: string,
    to: "done" | "new",
    fields?: Record<string, Obj>,
    ex?: Partial<Tr>,
  ): Tr => ({
    id,
    name: id,
    to: st(to),
    hasScreen: !!fields,
    ...(fields ? { fields } : {}),
    ...ex,
  });
  const resD = fm("resolution", {
    hasDefaultValue: true,
    defaultValue: done,
    allowedValues: [done],
  });
  c.st.transitions = (i) => [
    tOf("51", "done", undefined, {
      isConditional: true,
      available: i.key !== "PROJ-2",
    }),
    tOf("52", "done", { resolution: resD }),
  ];
  const ids2 = (await c.g(t2)).transitions.map((t) => t.id);
  eq(ids2, ["52"]);
  const u2 = (await c.g(`${t2}?includeUnavailableTransitions=true`))
    .transitions;
  const av2 = u2.map((t) => [t.id, t.isAvailable]);
  eq(av2, [
    ["51", false],
    ["52", true],
  ]);
  await c.all(`POST ${t2}`, [tr("51"), tr("52", f({ resolution: null }))]);
  eq(await c.s(`POST ${t2}`, tr("52")), 204);
  eq((await c.g(P2)).fields.resolution, done);
  c.st.limits = { commentsPerIssue: 0 };
  const cmF = {
    comment: fm("comment", { required: false, operations: ["add"] }),
  };
  c.st.transitions = () => [tOf("61", "new", cmF)];
  const trCm = tr("61", u({ comment: [{ add: { body: adf("x") } }] }));
  eq(await c.s(`POST ${t2}`, trCm), 413);
});

test("assign: unknown, inactive, ineligible, per-project default, TZ", async () => {
  await using c = open();
  c.j.put(mk(1, T0));
  const asg = `PUT ${P1}/assignee`;
  const as = (accountId: string | null) => ({ accountId });
  eq(await c.s(asg, as("nobody")), 400);
  c.st.defaultAssignee = { [PID]: act("def-1", "Default") };
  for (const x of [
    act("acc-1", "Hub"),
    act("gone", "G", "atlassian", false),
    act("no-e", "N"),
  ])
    c.st.knownUsers.set(x.accountId, x);
  c.st.can = (w, p) => !(w.accountId === "no-e" && p === "ASSIGNABLE_USER");
  const badU = [{}, { name: "acc-1" }, ...["unknown", "gone", "no-e"].map(as)];
  await c.all(asg, badU);
  await c.all(asg, ["acc-1", null, "-1"].map(as), 204);
  const p1 = await c.g(`${P1}/changelog?startAt=0&maxResults=2`);
  const p2 = await c.g(`${P1}/changelog?startAt=2&maxResults=2`);
  const pgMeta = [p1.isLast, !!p1.nextPage, p1.values.length, p2.isLast];
  eq(pgMeta, [false, true, 2, true]);
  expect(p1.values[0]?.created).toMatch(/\+0200$/);
  const its = [...p1.values, ...p2.values].flatMap((v) => v.items);
  const rows = its.map((i) => [i.fieldId, i.from, i.to]);
  eq(rows, [
    ["assignee", null, "acc-1"],
    ["assignee", "acc-1", null],
    ["assignee", null, "def-1"],
  ]);
});

test("edits, create/subtask/field rules, returnIssue changelog, ids", async () => {
  await using c = open();
  const [C1, C2, C3] = [
    "customfield_10010",
    "customfield_10020",
    "customfield_10030",
  ];
  c.st.requiredFields = { [PID]: [C1] };
  c.st.customFields = {
    [C1]: { name: "Ref", type: "textfield" },
    [C2]: { name: "Notes", type: "textarea" },
    [C3]: { name: "Lock", type: "textfield", editable: false },
  };
  c.j.put(mk(1, T0, { labels: ["keep", "drop"] }));
  c.j.put(mk(1, T0, {}, { id: "20099", key: "ELSE-1", projectId: ALT }));
  await c.all(`PUT ${P1}`, [
    f({ status: st("done") }),
    u({ status: [{ set: st("done") }] }),
    f({ invented: 1 }),
    f({ [C3]: "no" }),
    f({ labels: ["has space"] }),
    u({ labels: [{ add: "has space" }] }),
    f({ environment: "plain" }),
    f({ [C2]: "plain" }),
    f({ [C1]: adf("x") }),
  ]);
  const ov = `PUT ${P1}?overrideEditableFlag=true`;
  eq(await c.s(ov, f({ [C3]: "ok" })), 403);
  c.st.overrideActors.add("5b10:example");
  c.st.permissions = new Set([...c.st.permissions, "ADMINISTER"]);
  eq(await c.s(ov, f({ [C3]: "ok" })), 204);
  const edBody = {
    ...f({ priority: { id: "2" }, [C1]: "EXT-1", [C2]: adf("Hi") }),
    ...u({ labels: [{ add: "added" }, { remove: "drop" }] }),
  };
  const ed = await c.r(`PUT ${P1}?returnIssue=true&expand=changelog`, edBody);
  eq([ed.status, ed.data.fields.status.name], [200, "To Do"]);
  eq(ed.data.fields.labels, ["keep", "added"]);
  const its = ed.data.changelog.histories[0]?.items ?? [];
  const it = (id: string) => its.find((i) => i.fieldId === id);
  const c1Want = { field: "Ref", fieldtype: "custom", toString: "EXT-1" };
  expect(it(C1)).toMatchObject(c1Want);
  eq([it(C2)?.toString, it("priority")?.toString], ["Hi", "High"]);
  const noObj = its.every(
    (i) => !String(i.toString).includes("[object Object]"),
  );
  eq(noObj, true);
  const badNew = await c.r("POST /issue", f(TASK));
  eq([badNew.status, C1 in badNew.data.errors], [400, true]);
  const subT = { name: "Sub-task" };
  const cf = (ex: Obj) => f({ ...TASK, [C1]: "req", ...ex });
  await c.all("POST /issue", [
    cf({ issuetype: { name: "Fake" } }),
    cf({ issuetype: subT }),
    cf({ issuetype: subT, parent: { key: "ELSE-1" } }),
    cf({ environment: "plain" }),
  ]);
  const crB = { ...cf({ description: adf("Body") }), transition: { id: "21" } };
  const cr = await c.r("POST /issue", crB);
  const crGot = [cr.status, cr.data.key, cr.data.transition?.status];
  eq(crGot, [201, "PROJ-2", 200]);
  const subB = cf({ issuetype: subT, parent: { key: "PROJ-1" } });
  const sub = await c.r("POST /issue", subB);
  c.st.subtasksEnabled = false;
  eq([sub.status, await c.s("POST /issue", subB)], [201, 400]);
  c.st.subtasksEnabled = true;
  const setP = (v: Obj) => u({ parent: [{ set: v }] });
  eq(await c.s(`PUT /issue/${sub.data.key}`, setP({ none: true })), 400);
  eq(await c.s(`PUT ${P2}`, setP({ key: "PROJ-1" })), 204);
  eq(await c.s(`PUT ${P2}`, setP({ none: true })), 204);
  const othB = f({ ...TASK, project: { key: "ELSE" } });
  const oth = await c.r("POST /issue", othB);
  eq([oth.status, oth.data.key], [201, "ELSE-2"]);
  expect(oth.data.id).not.toBe(cr.data.id);
  eq(await c.s(`GET ${P1}`), 200);
});

test("ADF rules, comments & limits, property UTF-8 bytes, link comments", async () => {
  await using c = open();
  c.j.put(mk(1, 0), mk(2, 0), mk(3, 0));
  const cmU = `${P1}/comment`;
  const pr = `${P1}/properties`;
  const lk = "POST /issueLink";
  const badAdf = [
    "plain",
    adf(""),
    para({ type: "invented" }),
    para({ type: "paragraph", content: [] }),
    doc([{ type: "heading", attrs: { level: 9 }, content: [] }]),
    para(tx("x", [{ type: "link" }])),
    para(tx("x", [{ type: "code" }, { type: "strong" }])),
    doc([{ type: "codeBlock", content: [tx("x", [{ type: "strong" }])] }]),
  ];
  await c.all(
    `POST ${cmU}`,
    badAdf.map((body) => ({ body })),
  );
  const cm = await c.r(`POST ${cmU}`, { body: adf("lease:1") });
  const pg = await c.g(`${cmU}?orderBy=created`);
  eq([cm.status, pg.maxResults, pg.comments.length], [201, 100, 1]);
  eq(await c.s(`GET ${cmU}?orderBy=bad`), 400);
  eq(await c.s(`DELETE ${cmU}/${cm.data.id}`), 204);
  c.st.limits = { commentsPerIssue: 1, linksPerIssue: 1 };
  eq(await c.s(`POST ${cmU}`, { body: adf("1") }), 201);
  eq(await c.s(`POST ${cmU}`, { body: adf("2") }), 413);
  c.st.limits = {};
  const [lim, big] = ["é".repeat(16_383), "é".repeat(16_384)];
  eq((await c.r(`PUT ${pr}/jig`, undefined, TOK, "")).status, 400);
  const badIn = {
    properties: [
      { key: "s", value: 1 },
      { key: "b", value: big },
    ],
  };
  await c.go([
    [`PUT ${pr}/jig`, lim, 201],
    [`PUT ${pr}/jig`, big, 400],
    [`PUT ${pr}/jig`, { v: 2 }, 200],
    [`PUT ${pr}/${"é".repeat(128)}`, true, 400],
    [`PUT ${P1}`, badIn, 400],
    [`GET ${pr}/s`, 404],
  ]);
  eq((await c.g(`${P1}?properties=jig`)).properties, { jig: { v: 2 } });
  const spQ = { jql: `project = ${PID}`, properties: ["jig"] };
  const sp = await c.d(`POST ${S}`, spQ);
  eq(sp.issues.find((i) => i.id === "20001")?.properties, { jig: { v: 2 } });
  eq(await c.s(`DELETE ${pr}/jig`), 204);
  eq(await c.s(`GET ${pr}/jig`), 404);
  const lcm = (t: string) => ({ ...LINK, comment: { body: adf(t) } });
  await c.all(lk, [lcm("a"), lcm("b")], 201);
  const gotC = (await c.g(cmU)).comments.slice(-2).map((x) => x.body);
  eq(gotC, [adf("a"), adf("b")]);
  eq((await c.g(`${P2}/comment`)).comments, []);
  const rel = ln("PROJ-1", "PROJ-3", "Relates");
  eq(await c.s(lk, { ...rel, comment: { body: "bad" } }), 400);
  c.st.can = (_w, p) => p !== "ADD_COMMENTS";
  eq(await c.s(lk, { ...rel, comment: { body: adf("no") } }), 400);
  c.st.can = undefined;
  eq((await c.g("/issue/PROJ-3")).fields.issuelinks, []);
  c.st.limits = { linksPerIssue: 1 };
  eq(await c.s(lk, rel), 413);
  c.st.limits = {};
  const lid = (await c.g(P2)).fields.issuelinks[0]?.id ?? "";
  c.st.issueLinkingEnabled = false;
  eq(await c.s(`DELETE /issueLink/${lid}`), 404);
  c.st.issueLinkingEnabled = true;
  eq(await c.s(`DELETE /issueLink/${lid}`), 204);
});

test("per-context permissions, visibility, link rights, mypermissions", async () => {
  const auth = A.atlassian({ cloudId: F.CLOUD_ID, nowMs: () => T0 });
  await using c = open({ auth });
  c.j.put(mk(1, 0));
  c.j.put(mk(2, 0, {}, { id: "20002", key: "ELSE-1", projectId: ALT }));
  const tA = await tokFor(c, auth, "write", "alice");
  const tB = await tokFor(c, auth, "write", "bob");
  const pm = (q: string, t = tA) => c.g(`/mypermissions?${q}`, t);
  c.st.issueSecurity.set("20001", new Set(["alice"]));
  eq(await c.s(`GET ${P1}`, undefined, tA), 200);
  eq(await c.s(`GET ${P1}`, undefined, tB), 404);
  c.st.issueSecurity.clear();
  c.st.memberships.set("alice", { roles: ["Developers"] });
  const vis = { type: "role", value: "Developers" };
  const cNo = { body: adf("no"), visibility: vis };
  eq(await c.s(`POST ${P1}/comment`, cNo, tB), 400);
  const cOk = { body: adf("sec"), visibility: vis };
  const priv = await c.r(`POST ${P1}/comment`, cOk, tA);
  eq([priv.status, priv.data.visibility], [201, vis]);
  eq((await c.g(`${P1}/comment`, tB)).comments, []);
  const pid = priv.data.id;
  eq(await c.s(`DELETE ${P1}/comment/${pid}`, undefined, tB), 404);
  const badPm = `GET /mypermissions?commentId=${pid}&permissions=EDIT_ISSUES`;
  eq(await c.s(badPm, undefined, tB), 400);
  const cp = await pm(`commentId=${pid}&permissions=BROWSE_PROJECTS`, tB);
  eq(cp.permissions.BROWSE_PROJECTS?.havePermission, false);
  c.st.can = (w, p, { projectId }) =>
    p !== "LINK_ISSUES" ||
    (w.accountId === "alice" ? projectId === ALT : projectId === PID);
  eq(await c.s("POST /issueLink", ln("ELSE-1", "PROJ-1"), tA), 404);
  eq(await c.s("POST /issueLink", ln("PROJ-1", "ELSE-1"), tA), 201);
  const lid = (await c.g("/issue/ELSE-1", tA)).fields.issuelinks[0]?.id ?? "";
  eq(await c.s(`DELETE /issueLink/${lid}`, undefined, tB), 204);
  eq(await c.s("GET /mypermissions?permissions=BAD", undefined, tA), 400);
  const missPm =
    "GET /mypermissions?issueKey=PROJ-999&permissions=BROWSE_PROJECTS";
  eq(await c.s(missPm, undefined, tA), 404);
  const pA = await pm("projectKey=PROJ&permissions=LINK_ISSUES");
  const pB = await pm("projectKey=ELSE&permissions=LINK_ISSUES");
  eq(pA.permissions.LINK_ISSUES?.havePermission, false);
  eq(pB.permissions.LINK_ISSUES?.havePermission, true);
});

test("search lag, repeated writes, bounded JQL, cap, tokens, key sort", async () => {
  await using c = open({ pageSize: 2 });
  Object.assign(c.st, { searchLagMs: 60_000, historyLagMs: 30_000 });
  c.j.put(mk(1, T0, { summary: "first", labels: ["before"] }));
  const jql = `project = ${PID}`;
  const q = (b: Obj) => c.d(`POST ${S}`, { jql, ...b });
  eq(await c.s(`GET ${S}?jql=`), 400);
  await c.all(`POST ${S}`, [
    { jql: "" },
    { jql, reconcileIssues: Array(51).fill(20_001) },
    { jql, properties: ["a", "b", "c", "d", "e", "f"] },
    { jql, nextPageToken: "1" },
  ]);
  const ed = {
    ...f({ summary: "second" }),
    ...u({ labels: [{ add: "after" }] }),
  };
  await c.r(`PUT ${P1}`, ed);
  const newId = Number((await c.d("POST /issue", f(TASK))).id);
  const st1 = (await q({ fields: ["summary", "labels"] })).issues;
  const want = {
    id: "20001",
    key: "PROJ-1",
    fields: { summary: "first", labels: ["before"] },
  };
  eq(st1, [want]);
  const rec = (await q({ fields: ["labels"], reconcileIssues: [20001, newId] }))
    .issues;
  eq(rec.map((i) => i.id).sort(), ["20001", String(newId)]);
  const clN = async () => (await c.g(`${P1}/changelog`)).values.length;
  eq(await clN(), 0);
  c.tick(30_000);
  eq(await clN(), 1);
  c.tick(30_000);
  await c.r(`PUT ${P1}`, f({ summary: "third" }));
  const s2 = (await q({ fields: ["summary"] })).issues;
  eq(s2.find((i) => i.id === "20001")?.fields?.summary, "second");
  c.st.searchLagMs = 0;
  for (const n of [2, 10, 3]) c.j.put(mk(n, 5_000, {}, { createdMs: 100 }));
  const qOrd = `${jql} ORDER BY created ASC, key ASC`;
  const oBase = { jql: qOrd, fields: ["summary"], reconcileIssues: [20002] };
  const pg1 = await q(oBase);
  const badT = {
    jql: qOrd,
    nextPageToken: pg1.nextPageToken,
    reconcileIssues: [],
  };
  eq(await c.s(`POST ${S}`, badT), 400);
  const pg2 = await q({ ...oBase, nextPageToken: pg1.nextPageToken });
  const ks = (pg: D) => pg.issues.map((i) => i.key);
  eq(
    [ks(pg1), ks(pg2)],
    [
      ["PROJ-1", "PROJ-2"],
      ["PROJ-3", "PROJ-10"],
    ],
  );
});

test("HTTP errors: 400, 401, 403, 404, 409, 422, 429 (with/without Retry-After)", async () => {
  await using c = open();
  c.j.put(mk(1, 1_000));
  const ab = { accountId: "5b10:example" };
  const eb = f({ summary: "x" });
  const base = {
    permissions: c.st.permissions,
    conflict: false,
    configError: false,
    rateLimit: undefined,
  };
  const br = { permissions: new Set(["BROWSE_PROJECTS"]) };
  type E = readonly [
    string,
    unknown,
    number,
    boolean,
    Partial<typeof c.st>?,
    string?,
  ];
  const cases: readonly E[] = [
    [`POST ${P1}/transitions`, {}, 400, true],
    [`GET ${P1}`, undefined, 401, true, {}, "wrong"],
    [`PUT ${P1}/assignee`, ab, 403, true, br],
    ["GET /issue/PROJ-999", undefined, 404, true],
    [`PUT ${P1}`, eb, 409, false, { conflict: true }],
    [`PUT ${P1}`, eb, 422, true, { configError: true }],
  ];
  for (const [mp, body, code, hasJ, patch, tok] of cases) {
    Object.assign(c.st, base, patch);
    const r = await c.r(mp, body, tok ?? TOK);
    eq(r.status, code);
    eq(hasJ ? Array.isArray(r.data.errorMessages) : r.text === "", true);
  }
  const rls = [
    [{ retryAfterSec: 45, reason: "jira-quota-global-based" as const }, "45"],
    [{ retryAfter: null, reason: "jira-quota-tenant-based" as const }, null],
  ] as const;
  for (const [rateLimit, ra] of rls) {
    Object.assign(c.st, base, { rateLimit });
    const r = await c.r(`PUT ${P1}/assignee`, ab);
    eq([r.status, r.text, r.headers.get("retry-after")], [429, "", ra]);
    eq(r.headers.get("ratelimit-reason"), rateLimit.reason);
  }
});

test("refresh rotation, leeway, inactivity, revocation, read-only & browse-only", async () => {
  let ms = T0;
  const auth = A.atlassian({ cloudId: F.CLOUD_ID, nowMs: () => ms });
  await using c = open({ auth });
  c.st.nowMs = () => ms;
  c.j.put(mk(1, ms), mk(2, ms));
  const { id: client_id, secret: client_secret } = auth.clients.write;
  const exch = () => authCode(c, auth, "write");
  const ref = (refresh_token: string) => {
    const b = {
      client_id,
      client_secret,
      grant_type: "refresh_token",
      refresh_token,
    };
    return c.r("POST /oauth/token", b, null);
  };
  const asg = { accountId: A.HUB_ACCOUNT };
  const ex = await exch();
  const r1 = ex.refresh_token;
  eq(await c.s(`PUT ${P1}/assignee`, asg, ex.access_token), 204);
  const tA = await ref(r1);
  ms += A.LEEWAY_MS - 1_000;
  const tB = await ref(r1);
  eq([tA.status, tB.status], [200, 200]);
  expect(tA.data.refresh_token).not.toBe(tB.data.refresh_token);
  ms += 1_000;
  const late = await ref(r1);
  eq([late.status, late.data.error], [403, "invalid_grant"]);
  const resU = "GET /oauth/token/accessible-resources";
  await c.go(
    [
      [`GET ${P1}`, 401],
      [resU, 401],
    ],
    tB.data.access_token,
  );
  const g2 = await exch();
  const [s1, s2] = [await ref(g2.refresh_token), await ref(g2.refresh_token)];
  eq((await ref(s1.data.refresh_token)).status, 403);
  eq((await ref(s2.data.refresh_token)).status, 200);
  const g3 = await exch();
  ms += A.LIFE_MS + 1;
  eq(await c.s(`GET ${P1}`, undefined, g3.access_token), 401);
  ms += 90 * 24 * A.LIFE_MS;
  eq((await ref(g3.refresh_token)).status, 403);
  const rTok = await tokFor(c, auth, "read");
  eq(await c.s(`GET ${P1}`, undefined, rTok), 200);
  eq(await c.s(`POST ${S}`, { jql: `project = ${PID}` }, rTok), 200);
  const deny = await c.r(`PUT ${P1}/assignee`, asg, rTok);
  eq([deny.status, "errorMessages" in deny.data], [401, false]);
  const wTok = await tokFor(c, auth, "write");
  c.st.permissions = new Set(["BROWSE_PROJECTS"]);
  const pmU = "/mypermissions?permissions=BROWSE_PROJECTS,ASSIGN_ISSUES";
  eq((await c.g(pmU, wTok)).permissions.ASSIGN_ISSUES?.havePermission, false);
  eq((await c.g(`${P1}/transitions`, wTok)).transitions, []);
  const denyRows: readonly Row[] = [
    [`PUT ${P1}/assignee`, asg, 403],
    [`POST ${P1}/transitions`, { transition: { id: "21" } }, 400],
    [`PUT ${P1}`, f({ summary: "x" }), 400],
    [`POST ${P1}/comment`, { body: adf("hi") }, 404],
    [`PUT ${P1}/properties/k`, { a: 1 }, 403],
    ["POST /issue", f(TASK), 400],
    ["POST /issueLink", LINK, 404],
  ];
  await c.go(denyRows, wTok);
});

test("person & automation changes between read/write appear in changelog", async () => {
  await using c = open();
  c.j.put(mk(1, T0));
  const auto = act("auto-1", "Auto", "app");
  c.st.beforeWrite = () => {
    c.tick(1_000);
    c.j.change("PROJ-1", { assignee: act("person-1", "Ada") });
    c.tick(1_000);
    c.j.change("PROJ-1", { status: st("indeterminate") }, auto);
    c.tick(1_000);
    return undefined;
  };
  eq(await c.s(`PUT ${P1}/assignee`, { accountId: "5b10:example" }), 204);
  const vs = (await c.g(`${P1}/changelog`)).values;
  const row = (e: H) => {
    const x = e.items[0];
    return [
      e.author.accountId,
      e.author.accountType,
      x?.fieldId,
      x?.from,
      x?.to,
    ];
  };
  eq(vs.map(row), [
    ["person-1", "atlassian", "assignee", null, "person-1"],
    ["auto-1", "app", "status", "1", "3"],
    ["5b10:example", "atlassian", "assignee", "person-1", "5b10:example"],
  ]);
  c.st.expandChangelogLimit = 2;
  const exp = (await c.g(`${P1}?expand=changelog`)).changelog;
  const who = exp.histories.map((h) => h.author.accountId);
  eq([exp.total, who], [3, ["5b10:example", "auto-1"]]);
});

test("kill before/after every write (POST/PUT/DELETE) records order & body", async () => {
  await using c = open();
  const f1 = (k: string) => c.j.issues.get("20001")?.fields[k];
  const lN = () =>
    ((c.j.issues.get("20002")?.fields.issuelinks ?? []) as unknown[]).length;
  const cmN = async () => (await c.g(`${P1}/comment`)).comments.length;
  const prS = () => c.s(`GET ${P1}/properties/k`);
  type Ok = () => boolean | Promise<boolean>;
  async function pair(mp: string, body: unknown, ok: Ok) {
    const method = mp.split(" ")[0];
    for (const after of [false, true]) {
      const ord = c.j.requests.length + 1;
      c.st.beforeWrite = after ? undefined : () => "kill";
      c.st.afterWrite = after ? () => "kill" : undefined;
      await expect(c.r(mp, body)).rejects.toThrow();
      const hit =
        body !== undefined
          ? { order: ord, method, body }
          : { order: ord, method };
      expect(c.j.requests.at(-1)).toMatchObject(hit);
      eq(await ok(), after);
    }
    c.st.beforeWrite = c.st.afterWrite = undefined;
  }
  c.st.knownUsers.set("acc-1", act("acc-1", "Hub"));
  c.j.put(mk(1, T0), mk(2, T0));
  c.tick(1_000);
  const t21 = { transition: { id: "21" } };
  const addX = u({ labels: [{ add: "x" }] });
  const a1 = { accountId: "acc-1" };
  type W = readonly [string, unknown, Ok];
  const rows: readonly W[] = [
    [`PUT ${P1}/assignee`, a1, () => f1("assignee") !== null],
    [`POST ${P1}/transitions`, t21, () => (f1("status") as Obj)?.id === "3"],
    [`PUT ${P1}`, addX, () => (f1("labels") as string[]).includes("x")],
    [`POST ${P1}/comment`, { body: adf("m") }, async () => (await cmN()) === 1],
    [`PUT ${P1}/properties/k`, { ok: true }, async () => (await prS()) === 200],
    ["POST /issue", f(TASK), () => c.j.issues.size === 3],
    ["POST /issueLink", LINK, () => lN() === 1],
  ];
  for (const [mp, body, ok] of rows) await pair(mp, body, ok);
  const cid = (await c.g(`${P1}/comment`)).comments[0]?.id ?? "";
  const lid = (await c.g(P2)).fields.issuelinks[0]?.id ?? "";
  const dels: readonly [string, Ok][] = [
    [`DELETE ${P1}/comment/${cid}`, async () => (await cmN()) === 0],
    [`DELETE ${P1}/properties/k`, async () => (await prS()) === 404],
    [`DELETE /issueLink/${lid}`, () => lN() === 0],
  ];
  for (const [mp, ok] of dels) await pair(mp, undefined, ok);
});

test("no product file imports the Jira stand-in or its OpenAPI fixture", () => {
  const dirs = [
    "packages",
    "plugin",
    "dashboard",
    "website",
    "lib",
    "scripts",
    "tools/hub-install",
  ];
  const glob = new Bun.Glob("**/*.{ts,tsx,js,mjs}");
  const scan = (d: string) => {
    const full = join(ROOT, d);
    return existsSync(full)
      ? [...glob.scanSync(full)].map((p) => join(full, p))
      : [];
  };
  const files = dirs
    .flatMap(scan)
    .filter((p) => !/\/(node_modules|dist|__tests__)\/|\.test\.[^/]+$/.test(p));
  expect(files.length).toBeGreaterThan(50);
  const bad =
    /(?:hub-jira-fixture|hub-jira-writes|hub-jira-rules|jira-sign-in-fixture|jira-cloud-openapi)/;
  eq(
    files.filter((p) => bad.test(readFileSync(p, "utf8"))),
    [],
  );
});

const sFld = (k: string, operations: string[], ex?: Obj) => ({
  key: k,
  name: k,
  required: true,
  operations,
  schema: { type: k, system: k },
  ...ex,
});

test("transition obeys screen priority values and adds multiple comments", async () => {
  await using c = open();
  c.j.put(mk(1, T0));
  const med = { id: "3", name: "Medium" };
  const [high, mp, tr] = [{ id: "2" }, `POST ${P1}/transitions`, { id: "77" }];
  const fields = {
    priority: sFld("priority", ["set"], { allowedValues: [med] }),
    comment: sFld("comment", ["add"], { required: false }),
  };
  const cms = [{ add: { body: adf("a") } }, { add: { body: adf("b") } }];
  const [ok, t] = [
    { transition: tr, ...f({ priority: med }), ...u({ comment: cms }) },
    { id: "77", name: "R", to: st("indeterminate"), hasScreen: true, fields },
  ];
  c.st.transitions = { "1": [t] };
  const scr = await c.g(`${P1}/transitions?expand=transitions.fields`);
  expect(scr.transitions[0]?.fields?.priority).toMatchObject({
    allowedValues: [med],
  });
  await c.go([
    [mp, { transition: tr, ...f({ priority: high }) }, 400],
    [mp, { transition: tr, ...u({ priority: [{ set: high }] }) }, 400],
  ]);
  eq((await c.g(P1)).fields.status.name, "To Do");
  eq(await c.s(mp, ok), 204);
  const f1 = (await c.g(P1)).fields;
  eq([f1.priority, f1.status.name], [med, "In Progress"]);
  eq((await c.g(`${P1}/comment`)).comments.length, 2);
});

test("scoped per-issue and burst rate limits leave unrelated work open", async () => {
  await using c = open();
  c.j.put(mk(1, T0), mk(2, T0));
  const asg = { accountId: "5b10:example" };
  const tr = { transition: { id: "21" } };
  await c.go([
    [`PUT ${P1}/assignee`, asg, 204],
    ["POST /issueLink", LINK, 201],
  ]);
  const lid = (await c.g(P2)).fields.issuelinks[0]?.id ?? "";
  c.st.rateLimit = {
    reason: "jira-per-issue-on-write",
    issue: "20001",
    retryAfterSec: 4,
  };
  const lim = await c.r(`POST ${P1}/transitions`, tr);
  eq([lim.status, lim.headers.get("retry-after")], [429, "4"]);
  await c.go([
    ["PUT /issue/20001/assignee", asg, 429],
    ["POST /issueLink", LINK, 429],
    [`DELETE /issueLink/${lid}`, 429],
    [`PUT ${P2}/assignee`, asg, 204],
    ["POST /issue", f(TASK), 201],
    [`GET ${P1}`, 200],
  ]);
  const f1 = (await c.g(P1)).fields;
  const aid = (f1.assignee as Obj)?.accountId;
  eq([f1.status.name, aid], ["To Do", asg.accountId]);
  const path = "/rest/api/3/issue/{issueIdOrKey}/transitions" as const;
  c.st.rateLimit = { reason: "jira-burst-based", path, method: "POST" };
  await c.go([
    [`POST ${P1}/transitions`, tr, 429],
    [`GET ${P1}/transitions`, 200],
    [`PUT ${P1}/assignee`, asg, 204],
  ]);
  c.st.rateLimit = undefined;
  eq(await c.s(`POST ${P1}/transitions`, tr), 204);
});

test("ADF inline cards must use either a URL or data", async () => {
  await using c = open();
  c.j.put(mk(1, T0));
  const url = "https://example.com/card";
  const card = (attrs: Obj) => ({ body: para({ type: "inlineCard", attrs }) });
  const mp = `POST ${P1}/comment`;
  await c.all(mp, [card({ url, data: {} }), card({}), card({ url: "" })]);
  eq((await c.g(`${P1}/comment`)).comments.length, 0);
  await c.go([
    [mp, card({ url }), 201],
    [mp, card({ data: { "@type": "Document" } }), 201],
  ]);
});

test("search serves claim properties from the same index snapshot as fields", async () => {
  await using c = open();
  c.st.searchLagMs = 60_000;
  c.j.put(mk(1, T0, { summary: "old" }));
  const base = { jql: `project = ${PID}`, fields: ["summary"] };
  const row = async (rec?: number[]) => {
    const q = { ...base, properties: ["jig.claim"] };
    const d = await c.d(`POST ${S}`, rec ? { ...q, reconcileIssues: rec } : q);
    const i = d.issues[0];
    return [i?.fields?.summary, i?.properties] as const;
  };
  const both = async (a: unknown, b: unknown) =>
    eq([await row(), await row([20001])], [a, b]);
  const [pA, pB] = [
    { "jig.claim": { owner: "a" } },
    { "jig.claim": { owner: "b" } },
  ];
  const pr = `${P1}/properties/jig.claim`;
  await c.go([
    [`PUT ${P1}`, f({ summary: "new" }), 204],
    [`PUT ${pr}`, { owner: "a" }, 201],
  ]);
  eq((await c.g(`${P1}?properties=jig.claim`)).properties, pA);
  await both(["old", undefined], ["new", pA]);
  c.tick(60_000);
  eq(await row(), ["new", pA]);
  eq(await c.s(`PUT ${pr}`, { owner: "b" }), 200);
  await both(["new", pA], ["new", pB]);
  c.tick(60_000);
  await c.go([
    [`DELETE ${pr}`, 204],
    [`GET ${pr}`, 404],
  ]);
  await both(["new", pB], ["new", {}]);
  c.tick(60_000);
  eq(await row(), ["new", {}]);
});

test("custom object edits record a history entry", async () => {
  await using c = open();
  const cf = "customfield_10040";
  c.st.customFields = { [cf]: { name: "Meta", type: "any" } };
  c.j.put(mk(1, T0, { [cf]: { flag: "old" } }));
  const ed = await c.r(
    `PUT ${P1}?returnIssue=true&expand=changelog`,
    f({ [cf]: { flag: "new" } }),
  );
  eq([ed.status, ed.data.fields[cf]], [200, { flag: "new" }]);
  const it = ed.data.changelog.histories[0]?.items[0];
  eq(
    [it?.field, it?.fieldId, it?.fieldtype, it?.fromString, it?.toString],
    ["Meta", cf, "custom", '{"flag":"old"}', '{"flag":"new"}'],
  );
  await c.go([
    [`PUT ${P1}`, f({ [cf]: { flag: "new" } }), 204],
    [`PUT ${P1}`, f({ [cf]: { id: "1", flag: "a" } }), 204],
    [`PUT ${P1}`, f({ [cf]: { id: "1", flag: "b" } }), 204],
  ]);
  const hs = (await c.g(`${P1}/changelog`)).values;
  const x = hs.at(-1)?.items[0];
  const want = [3, '{"flag":"a","id":"1"}', '{"flag":"b","id":"1"}'];
  eq([hs.length, x?.fromString, x?.toString], want);
});

test("unmodeled transition ops and write-route inputs fail loudly, never 2xx", async () => {
  await using j = start({ writable: true });
  j.state.nowMs = () => T0;
  const cf = "customfield_10050";
  j.state.customFields = {
    [cf]: { name: "L", type: "any", operations: ["add"] },
  };
  j.put(mk(1, T0, { [cf]: [] }), mk(2, T0));
  const f78 = {
    [cf]: sFld(cf, ["add"]),
    comment: sFld("comment", ["add", "edit"], { required: false }),
  };
  const s = st("indeterminate");
  j.state.transitions = {
    "1": [
      { id: "21", name: "S", to: s, hasScreen: false },
      { id: "78", name: "L", to: s, hasScreen: true, fields: f78 },
    ],
  };
  const [trP, cmP, edP, lkP] = [
    `POST ${P1}/transitions`,
    `POST ${P1}/comment`,
    `PUT ${P1}`,
    "POST /issueLink",
  ];
  const [t21, sum] = [{ transition: { id: "21" } }, f({ summary: "x" })];
  const [hm, cm] = [{ historyMetadata: { type: "p" } }, { body: adf("x") }];
  const pm = { properties: [{ key: "k", value: 1 }] };
  const t78 = (ex: Obj) => ({ transition: { id: "78" }, ...ex });
  const badAsg = { accountId: "5b10:example", active: false };
  const loopTr = { transition: { id: "21", looped: true } };
  const cases: readonly (readonly [string, unknown])[] = [
    [trP, t78(u({ [cf]: [{ add: { id: "1" } }] }))],
    [trP, t78(u({ comment: [{ edit: { id: "1", ...cm } }] }))],
    [`${trP}?preferFieldAssociatedErrors=true`, t21],
    [trP, { ...t21, ...hm }],
    [trP, loopTr],
    ["POST /issue?updateHistory=true", f(TASK)],
    ["POST /issue?preferFieldAssociatedErrors=true", f(TASK)],
    ["POST /issue", { ...f(TASK), ...hm }],
    ["POST /issue", { ...f(TASK), ...loopTr }],
    [`${edP}?notifyUsers=false`, sum],
    [`${edP}?returnIssue=true&expand=renderedFields`, sum],
    [`${edP}?expand=changelog`, sum],
    [edP, { ...sum, ...hm }],
    [edP, { ...sum, ...t21 }],
    [edP, u({ [cf]: [{ add: "x" }] })],
    [edP, f({ assignee: badAsg })],
    [`PUT ${P1}/assignee`, badAsg],
    [`${cmP}?expand=renderedBody`, cm],
    [cmP, { ...cm, ...pm }],
    [cmP, { ...cm, jsdPublic: false }],
    [lkP, { ...LINK, comment: { ...cm, ...pm } }],
    [lkP, { ...LINK, type: { name: "Blocks", inward: "x" } }],
    [lkP, { ...LINK, inwardIssue: { key: "PROJ-1", fields: {} } }],
  ];
  const msg = "the stand-in does not model this";
  for (const [mp, body] of cases) {
    const res = await req(j, mp, body);
    const fs = j.takeFaults();
    eq([res.status, fs.length], [501, 1]);
    expect(res.data.errorMessages?.[0]).toContain(msg);
    expect(fs[0]).toContain(msg);
  }
  eq((await req(j, trP, t78(f({ [cf]: [{ id: "1" }] })))).status, 400);
  const f1 = (await req(j, `GET ${P1}`)).data.fields;
  const got = [j.issues.size, f1.status.name, f1[cf], f1.issuelinks.length];
  eq(got, [2, "To Do", [], 0]);
  eq((await req(j, `GET ${P1}/comment`)).data.comments.length, 0);
});
