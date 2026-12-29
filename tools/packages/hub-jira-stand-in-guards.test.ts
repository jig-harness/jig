// Scope: guard tests for Jira stand-in default read-only refusal, screen defaults,
// write atomicity, identity-based changelog diffing, and raw fixture disposal.
import { expect, test } from "bun:test";
import * as F from "./hub-jira-fixture.ts";
import type { StandInTransition as Tr } from "./hub-jira-rules.ts";

const { JIRA_TOKEN: TOK, PROJECT_ID: PID } = F;
const { jiraIssue: mk, startStandInJira: start, status: st } = F;
const BASE = `/ex/jira/${F.CLOUD_ID}/rest/api/3`;
const P1 = "/issue/PROJ-1";
const P2 = "/issue/PROJ-2";
const T0 = 1_760_000_000_000;
const TASK = {
  project: { id: PID },
  issuetype: { name: "Task" },
  summary: "New",
};
const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);

type StandIn = ReturnType<typeof start>;
type Obj = Record<string, unknown>;
type D = {
  id: string;
  key: string;
  errorMessages?: string[];
  errors?: Obj;
  transition?: { status: number };
  fields: {
    status: { name: string };
    priority: { id: string; name: string };
    resolution: Obj | null;
    summary: string;
    issuelinks: { id: string }[];
    [k: string]: unknown;
  };
  comments: { id: string }[];
  values: {
    items: { fieldId: string; from: string | null; to: string | null }[];
  }[];
};

async function req(j: StandIn, mp: string, body?: unknown) {
  const [method = "GET", path = ""] = mp.split(" ");
  const headers: Record<string, string> = {
    authorization: `Bearer ${TOK}`,
    connection: "close",
  };
  const sent = body !== undefined ? JSON.stringify(body) : undefined;
  if (sent !== undefined) headers["content-type"] = "application/json";
  const init =
    sent !== undefined ? { method, headers, body: sent } : { method, headers };
  const res = await fetch(new URL(`${BASE}${path}`, j.url), init);
  const text = await res.text();
  const data = (text.startsWith("{") ? JSON.parse(text) : {}) as D;
  return { status: res.status, text, data };
}

const sFld = (k: string, ex?: Obj) => ({
  key: k,
  name: k,
  required: true,
  operations: ["set"],
  schema: { type: k, system: k },
  ...ex,
});

const trOf = (id: string, fields: Record<string, Obj>): Tr => ({
  id,
  name: id,
  to: st("indeterminate"),
  hasScreen: true,
  fields,
});

const consume = (j: StandIn) => j.takeFaults();

test("screen defaults obey screen allowedValues for required and optional fields", async () => {
  await using j = start({ writable: true });
  j.state.nowMs = () => T0;
  j.put(mk(1, T0));
  const med = { id: "3", name: "Medium" };
  const high = { id: "2", name: "High" };
  const done = { id: "10000", name: "Done" };
  const badRes = { id: "99999", name: "Bogus" };
  j.state.transitions = {
    "1": [
      trOf("71", {
        priority: sFld("priority", {
          allowedValues: [med],
          hasDefaultValue: true,
          defaultValue: high,
        }),
      }),
      trOf("72", {
        priority: sFld("priority", {
          required: false,
          allowedValues: [med],
          hasDefaultValue: true,
          defaultValue: high,
        }),
      }),
      trOf("73", {
        resolution: sFld("resolution", {
          allowedValues: [done],
          hasDefaultValue: true,
          defaultValue: badRes,
        }),
      }),
      trOf("74", {
        priority: sFld("priority", {
          allowedValues: [med],
          hasDefaultValue: true,
          defaultValue: { id: "3" },
        }),
      }),
    ],
  };
  for (const id of ["71", "72", "73"]) {
    const r = await req(j, `POST ${P1}/transitions`, { transition: { id } });
    eq(r.status, 400);
    const f = (await req(j, `GET ${P1}`)).data.fields;
    eq([f.status.name, f.priority, f.resolution], ["To Do", med, null]);
  }
  const ok = await req(j, `POST ${P1}/transitions`, {
    transition: { id: "74" },
  });
  eq(ok.status, 204);
  const f = (await req(j, `GET ${P1}`)).data.fields;
  eq([f.status.name, f.priority], ["In Progress", med]);
});

test("screen default without a value refuses loudly before storing anything", async () => {
  await using j = start({ writable: true });
  j.state.nowMs = () => T0;
  j.put(mk(1, T0));
  const med = { id: "3", name: "Medium" };
  j.state.transitions = {
    "1": [
      trOf("81", {
        priority: sFld("priority", { required: false, hasDefaultValue: true }),
      }),
      trOf("82", {
        priority: sFld("priority", { required: true, hasDefaultValue: true }),
      }),
    ],
  };
  for (const id of ["81", "82"]) {
    const r = await req(j, `POST ${P1}/transitions`, {
      transition: { id },
      properties: [{ key: "jig.claim", value: { owner: "a" } }],
    });
    eq(r.status, 501);
    const fs = consume(j);
    eq(fs.length, 1);
    expect(fs[0]).toContain("defaultValue for priority");
    const f = (await req(j, `GET ${P1}`)).data.fields;
    eq(f.status.name, "To Do");
    eq((await req(j, `GET ${P1}/properties/jig.claim`)).status, 404);
  }
  const explicit = await req(j, `POST ${P1}/transitions`, {
    transition: { id: "81" },
    fields: { priority: med },
  });
  eq(explicit.status, 204);
  eq((await req(j, `GET ${P1}`)).data.fields.status.name, "In Progress");
});

test("create stores nothing when initial transition fails with an error", async () => {
  await using j = start({ writable: true });
  j.state.nowMs = () => T0;
  const med = { id: "3", name: "Medium" };
  const high = { id: "2", name: "High" };
  j.state.transitions = {
    "1": [
      trOf("91", {
        priority: sFld("priority", { required: true, hasDefaultValue: true }),
      }),
      trOf("92", {
        priority: sFld("priority", { required: false, hasDefaultValue: true }),
      }),
      trOf("93", {
        priority: sFld("priority", {
          allowedValues: [med],
          hasDefaultValue: true,
          defaultValue: high,
        }),
      }),
    ],
  };
  for (const id of ["91", "92"]) {
    const r = await req(j, "POST /issue", {
      fields: TASK,
      properties: [{ key: "jig.claim", value: { owner: "a" } }],
      transition: { id },
    });
    eq(r.status, 501);
    eq(j.issues.size, 0);
    eq((await req(j, "GET /issue/20001")).status, 404);
    eq((await req(j, "GET /issue/20001/properties/jig.claim")).status, 404);
    eq(consume(j).length, 1);
  }
  const badDef = await req(j, "POST /issue", {
    fields: TASK,
    transition: { id: "93" },
  });
  eq(
    [badDef.status, badDef.data.id, badDef.data.transition?.status],
    [201, "20001", 400],
  );
  const f = (await req(j, "GET /issue/20001")).data.fields;
  eq([f.status.name, f.priority], ["To Do", med]);
});

test("other write routes never return >399 after storing a change", async () => {
  await using j = start({ writable: true });
  j.state.nowMs = () => T0;
  j.put(mk(1, T0), mk(2, T0));
  eq((await req(j, `POST ${P1}/comment`, { body: adf("seed") })).status, 201);
  eq((await req(j, `PUT ${P1}/properties/k`, { v: 1 })).status, 201);
  const lk = await req(j, "POST /issueLink", {
    type: { name: "Blocks" },
    inwardIssue: { key: "PROJ-1" },
    outwardIssue: { key: "PROJ-2" },
  });
  eq(lk.status, 201);
  const lid = (await req(j, `GET ${P2}`)).data.fields.issuelinks[0]?.id ?? "";

  // PUT /issue?returnIssue=true failing OpenAPI reply check must not commit.
  j.put(mk(1, T0, { priority: { id: 123 } }));
  const badEd = await req(j, `PUT ${P1}?returnIssue=true`, {
    fields: { summary: "leaked" },
    properties: [{ key: "leaked", value: true }],
  });
  eq(badEd.status, 400);
  eq(consume(j).length, 1);
  eq(j.issues.get("20001")?.fields.summary, "Issue 1");
  eq((await req(j, `GET ${P1}/properties/leaked`)).status, 404);
  eq((await req(j, `GET ${P1}/changelog`)).data.values.length, 0);

  // Mid-commit timestamp failure must not store partial changes on any write route.
  j.put(mk(1, T0));
  j.state.timeZone = "Not/A_Zone";
  const tzCases: readonly (readonly [string, unknown])[] = [
    [`PUT ${P1}/assignee`, { accountId: "5b10:example" }],
    [`POST ${P1}/transitions`, { transition: { id: "21" } }],
    [`POST ${P1}/comment`, { body: adf("leaked") }],
    [
      "POST /issueLink",
      {
        type: { name: "Relates" },
        inwardIssue: { key: "PROJ-1" },
        outwardIssue: { key: "PROJ-2" },
      },
    ],
  ];
  for (const [mp, body] of tzCases) {
    eq((await req(j, mp, body)).status, 400);
    eq(consume(j).length, 1);
  }
  j.state.timeZone = "Europe/Amsterdam";
  eq(j.issues.get("20001")?.fields.assignee, null);
  eq((j.issues.get("20001")?.fields.status as Obj)?.name, "To Do");
  eq((await req(j, `GET ${P1}/comment`)).data.comments.length, 1);
  eq((await req(j, `GET ${P2}`)).data.fields.issuelinks.length, 1);

  // Remaining write routes on error (>399) leave state untouched.
  const snap = async () => ({
    summary: j.issues.get("20001")?.fields.summary,
    status: (j.issues.get("20001")?.fields.status as Obj)?.name,
    assignee: j.issues.get("20001")?.fields.assignee,
    comments: (await req(j, `GET ${P1}/comment`)).data.comments.length,
    prop: (await req(j, `GET ${P1}/properties/k`)).status,
    links: (await req(j, `GET ${P2}`)).data.fields.issuelinks.length,
    logs: (await req(j, `GET ${P1}/changelog`)).data.values.length,
  });
  const s0 = await snap();
  const errs: readonly (readonly [string, unknown, number])[] = [
    [`PUT ${P1}/assignee`, { accountId: "nobody" }, 400],
    [`POST ${P1}/transitions`, { transition: { id: "999" } }, 400],
    [`DELETE ${P1}/comment/missing`, undefined, 404],
    [`PUT ${P1}/properties/k`, "x".repeat(40_000), 400],
    [`DELETE ${P1}/properties/missing`, undefined, 404],
    [
      "POST /issueLink",
      {
        type: { name: "Relates" },
        inwardIssue: { key: "PROJ-1" },
        outwardIssue: { key: "PROJ-2" },
        comment: { body: "not-adf" },
      },
      400,
    ],
    [`DELETE /issueLink/${lid}-nope`, undefined, 404],
  ];
  for (const [mp, body, code] of errs) {
    eq((await req(j, mp, body)).status, code);
  }
  eq(await snap(), s0);

  // Explicit lost answer via afterWrite is still allowed after storing.
  j.state.afterWrite = () => new Response(null, { status: 503 });
  eq(
    (await req(j, `PUT ${P1}`, { fields: { summary: "lost-ok" } })).status,
    503,
  );
  j.state.afterWrite = undefined;
  eq((await req(j, `GET ${P1}`)).data.fields.summary, "lost-ok");
});

test("same assignee or identified value produces no history entry", async () => {
  await using j = start({ writable: true });
  j.state.nowMs = () => T0;
  const cf = "customfield_10041";
  j.state.customFields = {
    [cf]: {
      name: "Choice",
      type: "any",
      allowedValues: [{ id: "1", value: "Alpha" }],
    },
  };
  j.put(
    mk(1, T0, {
      assignee: { accountId: "5b10:example", displayName: "Jig Hub" },
      priority: { id: "3", name: "Medium", iconUrl: "https://example.test/m" },
      parent: { id: "20002", key: "PROJ-2", fields: { summary: "P" } },
      [cf]: { id: "1", value: "Alpha", self: "https://example.test/opt/1" },
    }),
    mk(2, T0),
  );
  eq(
    (await req(j, `PUT ${P1}/assignee`, { accountId: "5b10:example" })).status,
    204,
  );
  eq(
    (
      await req(j, `PUT ${P1}`, {
        fields: {
          assignee: { accountId: "5b10:example" },
          priority: { id: "3" },
          parent: { id: "20002" },
          [cf]: { id: "1" },
        },
      })
    ).status,
    204,
  );
  eq((await req(j, `GET ${P1}/changelog`)).data.values, []);

  // Even a stale displayName on the same accountId creates no history entry.
  j.put(
    mk(1, T0, { assignee: { accountId: "5b10:example", displayName: "Old" } }),
  );
  eq(
    (await req(j, `PUT ${P1}/assignee`, { accountId: "5b10:example" })).status,
    204,
  );
  eq((await req(j, `GET ${P1}/changelog`)).data.values, []);

  // A genuinely different assignee still records history.
  j.state.knownUsers.set("acc-2", {
    accountId: "acc-2",
    displayName: "Two",
    accountType: "atlassian",
    active: true,
  });
  eq((await req(j, `PUT ${P1}/assignee`, { accountId: "acc-2" })).status, 204);
  const its = (await req(j, `GET ${P1}/changelog`)).data.values.flatMap(
    (v) => v.items,
  );
  eq(
    its.map((i) => [i.fieldId, i.from, i.to]),
    [["assignee", "5b10:example", "acc-2"]],
  );
});

test("raw fixture dispose fails on unnoticed faults and succeeds once consumed", async () => {
  // Unnoticed fault fails direct dispose.
  const j1 = start({ writable: true });
  j1.put(mk(1, T0));
  eq(
    (await req(j1, `PUT ${P1}?notifyUsers=false`, { fields: { summary: "x" } }))
      .status,
    501,
  );
  await expect(j1[Symbol.asyncDispose]()).rejects.toThrow(/fault/i);

  // Unnoticed fault fails `await using` block disposal too.
  await expect(
    (async () => {
      await using j2 = start();
      j2.put(mk(1, T0));
      eq(
        (await req(j2, `PUT ${P1}/assignee`, { accountId: "5b10:example" }))
          .status,
        400,
      );
    })(),
  ).rejects.toThrow(/fault/i);

  // Taking notice of faults via takeFaults() allows clean dispose; a later fault fails again.
  const j3 = start({ writable: true });
  j3.put(mk(1, T0));
  eq(
    (await req(j3, `PUT ${P1}?notifyUsers=false`, { fields: { summary: "x" } }))
      .status,
    501,
  );
  const taken = consume(j3);
  eq(taken.length, 1);
  expect(taken[0]).toContain("notifyUsers");
  eq(j3.faults, []);
  await j3[Symbol.asyncDispose]();

  // A later fault recorded after takeFaults() fails dispose again.
  const j4 = start({ writable: true });
  j4.put(mk(1, T0));
  eq(
    (await req(j4, `PUT ${P1}?notifyUsers=false`, { fields: { summary: "x" } }))
      .status,
    501,
  );
  eq(j4.takeFaults().length, 1);
  eq(
    (await req(j4, `PUT ${P1}?notifyUsers=false`, { fields: { summary: "y" } }))
      .status,
    501,
  );
  await expect(j4[Symbol.asyncDispose]()).rejects.toThrow(/fault/i);
});

test("reader tests see a stand-in that refuses every write by default", async () => {
  await using j = start();
  j.put(mk(1, T0), mk(2, T0));
  const before = structuredClone(j.issues.get("20001")?.fields);
  const writes: readonly [string, unknown?][] = [
    ["POST /issue", { fields: TASK }],
    [`PUT ${P1}`, { fields: { summary: "changed" } }],
    [`PUT ${P1}/assignee`, { accountId: "5b10:example" }],
    [`POST ${P1}/transitions`, { transition: { id: "21" } }],
    [`POST ${P1}/comment`, { body: adf("hi") }],
    [`DELETE ${P1}/comment/1`],
    [`PUT ${P1}/properties/jig.claim`, { token: "t" }],
    [`DELETE ${P1}/properties/jig.claim`],
    [
      "POST /issueLink",
      {
        type: { name: "Blocks" },
        inwardIssue: { key: "PROJ-1" },
        outwardIssue: { key: "PROJ-2" },
      },
    ],
    ["DELETE /issueLink/1"],
  ];
  for (const [mp, body] of writes) {
    const r = await req(j, mp, body);
    eq(r.status, 400);
    const faults = consume(j);
    eq(faults.length, 1);
    expect(faults[0]).toContain("read-only:");
  }
  eq(j.issues.size, 2);
  eq(j.issues.get("20001")?.fields, before);
  eq((await req(j, `GET ${P1}`)).status, 200);
  eq(j.faults, []);

  // Reader Hub helper also opens a default read-only stand-in.
  await using env = await F.openJiraHub();
  env.jira.put(mk(1, T0));
  eq(
    (await req(env.jira, `PUT ${P1}/assignee`, { accountId: "a" })).status,
    400,
  );
  const hubFaults = consume(env.jira);
  eq(hubFaults.length, 1);
  expect(hubFaults[0]).toContain("read-only:");
  eq((await req(env.jira, `GET ${P1}`)).status, 200);
  eq(env.jira.faults, []);
});
