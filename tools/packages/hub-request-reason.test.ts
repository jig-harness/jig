import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createWorkRequests,
  type ViewerWorkStore,
} from "../../packages/hub/src/core/viewer/work-requests.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import {
  recoverHubStorage,
  rehearseRecovery,
  type ViewerWorkRecord,
} from "../../packages/hub/src/storage/index.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { openFixture, send, tokens, tool } from "./hub-viewer-fixture.ts";
import { holdNamed } from "./hub-viewer-requests.ts";

type Fixture = Awaited<ReturnType<typeof openFixture>>;
type Verb = "retry" | "hold" | "release" | "stop";

const digestOf = (text: string) => digestBytes(new TextEncoder().encode(text));

/** A request's arguments, each kind under its own key. */
function request(verb: Verb, reason?: string, key = `${verb}-1`) {
  return {
    ...(verb === "stop"
      ? { scope: "drive" }
      : { expectedEvidenceRevision: 42 }),
    ...(verb === "retry" ? { attempt: 1 } : {}),
    workId: "work-7",
    idempotencyKey: key,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** The hold or stop that a release in these tests lifts. */
function named(fx: Fixture, verb: Verb) {
  if (verb !== "release") return {};
  const control = fx.db
    .query<{ request_id: string }, []>(
      `SELECT request_id FROM control_request WHERE disposition IS NULL
        AND action IN ('hold','stop') LIMIT 1`,
    )
    .get();
  return { holdId: holdNamed(control?.request_id ?? "none") };
}

/** Send one request through the feed and return its ID. */
async function ask(fx: Fixture, verb: Verb, reason?: string) {
  const sent = await send(fx.handler(), verb, {
    ...request(verb, reason),
    ...named(fx, verb),
  });
  expect(sent.status).toBe(200);
  return sent.body.payload.requestId;
}

const anchorPath = (fx: Fixture) => join(fx.dir, "anchor.sqlite");
const evidenceOf = (fx: Fixture) =>
  contents(anchorPath(fx), ["recovery_evidence"]);

/** Change the independent store behind the Hub's back. */
function inAnchor(fx: Fixture, statement: string, values: string[] = []) {
  using db = new Database(anchorPath(fx));
  db.run(statement, values);
}

async function blocks(fx: Fixture, key: string) {
  const refused = await send(
    fx.handler(),
    "retry",
    request("retry", undefined, key),
  );
  expect(refused.body.payload.code).toBe("work-stopped");
}

/** Every stored value of the named tables, as bytes. */
function contents(path: string, tables?: readonly string[]) {
  using db = new Database(path, { readonly: true });
  const names =
    tables ??
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type='table'",
      )
      .all()
      .map(({ name }) => name);
  return Buffer.concat(
    names.flatMap((name) =>
      db
        .query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`)
        .all()
        .flatMap((row) => Object.values(row))
        .map((cell) =>
          cell instanceof Uint8Array ? cell : Buffer.from(String(cell)),
        ),
    ),
  );
}

/** A database's own file and its write-ahead log. */
const files = (path: string) =>
  Buffer.concat(
    [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file)),
  );

test("keeps the text of every request out of the log and the Hub database", async () => {
  const fx = await openFixture();
  try {
    const reasons = {
      retry: "retry: Ada asked twice about the 🦊 build",
      hold: "hold: waiting on Grace's answer",
      release: "release: Grace answered",
      stop: "stop: wrong customer, see Edith",
    };
    for (const verb of ["retry", "hold", "release", "stop"] as const) {
      const requestId = await ask(fx, verb, reasons[verb]);
      const entry = fx.entries.at(-1);
      if (!entry) throw new Error("Missing log entry");
      const logged = Buffer.concat([
        entry.payload,
        Buffer.from(`${entry.decidedTransition}${entry.retryKey}`),
      ]);
      expect(logged.includes(reasons[verb])).toBe(false);
      expect(logged.includes(requestId)).toBe(true);
      expect(logged.includes(digestOf(reasons[verb]))).toBe(true);
    }
    const anchor = contents(anchorPath(fx), [
      "recovery_payload",
      "recovery_entry",
    ]);
    const hub = contents(fx.config.databasePath);
    for (const reason of Object.values(reasons)) {
      for (const stored of [anchor, hub, files(fx.config.databasePath)])
        expect(stored.includes(reason)).toBe(false);
      for (const stored of [anchor, hub])
        expect(stored.includes(digestOf(reason))).toBe(true);
    }
  } finally {
    fx.close();
  }
});

const text = "stop: wrong customer, see Edith";
const removed = { ok: true, value: { state: "removed" } } as const;

test("a purge removes the text for good and leaves the stop in force after a restore", async () => {
  const fx = await openFixture();
  try {
    const backup = join(fx.dir, "backup.sqlite");
    fx.db.query("VACUUM INTO ?").run(backup);
    // A byte order mark is part of what the person wrote.
    const reason = `\uFEFF${text}`;
    const requestId = await ask(fx, "stop", reason);
    expect(await fx.hub().readRequestReason(requestId)).toEqual({
      ok: true,
      value: { state: "recorded", text: reason },
    });
    expect(evidenceOf(fx).includes(text)).toBe(true);
    expect(await fx.hub().purgeRequestReason(requestId)).toEqual({
      ok: true,
      changed: true,
    });
    expect(evidenceOf(fx).includes(text)).toBe(false);
    expect(await fx.hub().readRequestReason(requestId)).toEqual(removed);
    expect(await fx.hub().purgeRequestReason(requestId)).toEqual({
      ok: true,
      changed: false,
    });
    const before = await send(fx.handler(), "show", { requestId });
    const hub = await fx.reopen("restore", backup);
    expect(await hub.readRequestReason(requestId)).toEqual(removed);
    const after = await send(fx.handler(), "show", { requestId });
    expect(after.body.payload).toEqual(before.body.payload);
    await blocks(fx, "after-restore");
  } finally {
    fx.close();
  }
});

test("recovery purges again what an older copy of the independent store brought back", async () => {
  const fx = await openFixture();
  try {
    const requestId = await ask(fx, "stop", text);
    const objectId = `request-reason:${requestId}`;
    inAnchor(fx, "CREATE TABLE older AS SELECT * FROM recovery_evidence");
    // A Hub that serves stops when another program has written its log.
    await fx.reopen();
    await fx.hub().purgeRequestReason(requestId);
    inAnchor(fx, "INSERT INTO recovery_evidence SELECT * FROM older");
    inAnchor(fx, "DROP TABLE older");
    inAnchor(fx, "DELETE FROM purge_marker");
    expect(evidenceOf(fx).includes(text)).toBe(true);
    const reopen = async (log = fx.anchor) => {
      const fence = await fx.anchor.readCoordinator(initial.instanceId);
      if (!fence.ok) throw new Error(fence.code);
      return recoverHubStorage(fx.config, {
        log,
        coordinator: fx.anchor,
        expectedFence: fence.value,
        reason: "reconcile",
      });
    };
    fx.hub()[Symbol.dispose]();
    // A rehearsal succeeds and leaves the purge to the recovery.
    const current = await fx.anchor.readCoordinator(initial.instanceId);
    if (!current.ok) throw new Error(current.code);
    expect(
      await rehearseRecovery(fx.config, {
        log: fx.anchor,
        coordinator: fx.anchor,
        expectedFence: current.value,
        reason: "reconcile",
      }),
    ).toMatchObject({ ok: true });
    expect(evidenceOf(fx).includes(text)).toBe(true);
    expect(
      await reopen({
        ...fx.anchor,
        purgeEvidence: async () => ({ ok: false, code: "unavailable" }),
      }),
    ).toEqual({ ok: false, code: "unavailable" });
    const hub = await fx.reopen();
    expect(evidenceOf(fx).includes(text)).toBe(false);
    expect(await fx.anchor.readPurgeMarkers(hub.fence)).toEqual({
      ok: true,
      value: [{ objectId, throughRevision: 1 }],
    });
    expect(await hub.readRequestReason(requestId)).toEqual(removed);
  } finally {
    fx.close();
  }
});

test("a lost or altered reason is a named answer and changes no decision", async () => {
  const fx = await openFixture();
  try {
    const requestId = await ask(fx, "stop", text);
    const read = () => fx.hub().readRequestReason(requestId);
    const other = Buffer.from("another reason").toString("hex");
    inAnchor(fx, `UPDATE recovery_evidence SET bytes=x'${other}'`);
    const altered = { ok: false, code: "payload-digest-mismatch" } as const;
    expect(await read()).toEqual(altered);
    // Also when the store's own digest was changed to match.
    inAnchor(fx, "UPDATE recovery_evidence SET digest=?", [
      digestOf("another reason"),
    ]);
    expect(await read()).toEqual(altered);
    inAnchor(fx, "DELETE FROM recovery_evidence");
    const missing = { ok: false, code: "payload-missing" } as const;
    expect(await read()).toEqual(missing);
    await blocks(fx, "while-missing");
    await fx.reopen();
    expect(await read()).toEqual(missing);
    await blocks(fx, "after-recovery");
    // A purge that has reached the independent store alone is no loss.
    inAnchor(fx, "INSERT INTO purge_marker VALUES (?,?,1,0)", [
      initial.instanceId,
      `request-reason:${requestId}`,
    ]);
    expect(await read()).toEqual(removed);
    inAnchor(fx, "ALTER TABLE coordinator RENAME TO unreachable");
    const unavailable = { ok: false, code: "unavailable" } as const;
    expect(await read()).toEqual(unavailable);
    inAnchor(fx, "ALTER TABLE unreachable RENAME TO coordinator");
    await ask(fx, "release");
    await ask(fx, "retry");
    fx.hub()[Symbol.dispose]();
    expect(await read()).toEqual(unavailable);
  } finally {
    fx.close();
  }
});

/** Call a work tool through the private MCP endpoint. */
async function callTool(fx: Fixture, verb: Verb, args: object) {
  const response = await fx.handler()(
    new Request("https://viewer.invalid/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokens.mcp}`,
      },
      body: JSON.stringify(tool(`hub_work_${verb}`, args)),
    }),
  );
  return { status: response.status, text: await response.text() };
}
async function callFeed(fx: Fixture, verb: Verb, args: object) {
  const { status, body } = await send(fx.handler(), verb, args);
  return { status, text: JSON.stringify(body) };
}

const limits = [
  ["retry", 256],
  ["hold", 512],
  ["release", 512],
  ["stop", 256],
] as const;

test.each([
  ["the feed", callFeed],
  ["MCP", callTool],
])(
  "%s takes a reason at its limit and names the limit to a longer one",
  async (_path, call) => {
    const fx = await openFixture();
    try {
      for (const [verb, limit] of limits) {
        // Two UTF-16 units each: the limit counts code points.
        const longest = "🦊".repeat(limit);
        const entries = fx.entries.length;
        const refused = await call(fx, verb, request(verb, `${longest}!`));
        expect(refused.status).toBe(400);
        expect(refused.text).toContain('"code":"invalid-request"');
        expect(refused.text).toContain(
          `The reason is too long. It can have at most ${limit} characters.`,
        );
        expect(refused.text).not.toContain("🦊");
        expect(fx.entries).toHaveLength(entries);
        const accepted = await call(fx, verb, {
          ...request(verb, longest),
          ...named(fx, verb),
        });
        expect(accepted.status).toBe(200);
        expect(fx.entries).toHaveLength(entries + 1);
      }
      const malformed = await call(fx, "stop", { reason: 7 });
      expect(malformed.text).toContain(
        "does not match the viewer operation schema",
      );
    } finally {
      fx.close();
    }
  },
);

test("the request logic refuses an over-long reason before it reaches the store", async () => {
  const unused = () => {
    throw new Error("The store was reached");
  };
  const store: ViewerWorkStore = { write: unused, findRequest: unused };
  const refused = await createWorkRequests(store).record(
    {
      instanceId: initial.instanceId,
      principalId: "viewer-human",
      principalKind: "human",
      audience: "cli",
      grantRevision: 7,
      grantExpiresAtMs: 2_000_000_000_000,
      scopeDigest: digestOf("scope"),
      repositories: ["sample/widgets"],
      capabilities: ["work.read", "work.operate"],
      fleetScope: "none",
      teamIds: [],
      visibleHostIds: [],
    },
    {
      kind: "work.hold",
      v: 1,
      id: "wire",
      payload: {
        workId: "work-7",
        expectedEvidenceRevision: 42,
        idempotencyKey: "hold-1",
        reason: "x".repeat(513),
      },
    },
    new AbortController().signal,
  );
  expect(refused).toMatchObject({ ok: false, code: "invalid-request" });
});

test("an append that is refused leaves no reason in the independent store", async () => {
  const fx = await openFixture();
  try {
    await ask(fx, "retry", "kept");
    const first = fx.entries[0];
    if (!first) throw new Error("Missing log entry");
    const bytes = new TextEncoder().encode(text);
    const evidence = {
      objectId: "request-reason:never-recorded",
      revision: 1,
      digest: digestBytes(bytes),
      bytes,
    };
    // Its place in the log is taken, so the entry is refused after the text.
    expect(
      await fx.anchor.append({ ...first, opId: "late", evidence }),
    ).toEqual({ ok: false, code: "checkpoint-mismatch" });
    expect(evidenceOf(fx).includes("kept")).toBe(true);
    expect(evidenceOf(fx).includes(text)).toBe(false);
  } finally {
    fx.close();
  }
});

test("a request without a reason has none to read or remove", async () => {
  const fx = await openFixture();
  try {
    const requestId = await ask(fx, "retry");
    const none = { ok: true, value: undefined } as const;
    expect(fx.hub().findViewerRequest(requestId)).toMatchObject({
      ok: true,
      value: { reasonDigest: null },
    });
    expect(fx.entries[0]?.evidence).toBeUndefined();
    expect(await fx.hub().readRequestReason(requestId)).toEqual(none);
    expect(await fx.hub().purgeRequestReason(requestId)).toEqual({
      ok: true,
      changed: false,
    });
    // An administrator's control is no viewer request.
    await fx.hub().recordWorkControl({
      requestId: "admin",
      target: "elsewhere",
      action: "stop",
      actor: "administrator",
      revision: 1,
    });
    for (const unknown of ["admin", "absent", ""]) {
      expect(await fx.hub().readRequestReason(unknown)).toEqual(none);
      expect(await fx.hub().purgeRequestReason(unknown)).toEqual({
        ok: false,
        code: "not-found",
      });
    }
  } finally {
    fx.close();
  }
});

test("a repeat after a purge returns the first receipt and not the text", async () => {
  const fx = await openFixture();
  try {
    const requestId = await ask(fx, "stop", text);
    await fx.hub().purgeRequestReason(requestId);
    expect(await ask(fx, "stop", text)).toBe(requestId);
    expect(evidenceOf(fx).includes(text)).toBe(false);
    expect(await fx.hub().readRequestReason(requestId)).toEqual(removed);
    expect(fx.entries).toHaveLength(1);
  } finally {
    fx.close();
  }
});

test("refuses a stored request that holds its reason or lacks the digest", async () => {
  const fx = await openFixture();
  try {
    const requestId = await ask(fx, "stop", text);
    const stored = fx.db
      .query<{ arguments: string }, []>("SELECT arguments FROM control_request")
      .get()?.arguments;
    const body = JSON.parse(stored ?? "");
    const { reasonDigest: _digest, ...undigested } = body;
    for (const damaged of [
      undigested,
      { ...body, reasonDigest: text },
      { ...body, args: { ...body.args, reason: text } },
    ]) {
      fx.db.run("UPDATE control_request SET arguments=?", [
        JSON.stringify(damaged),
      ]);
      const refusal = { code: "invalid-database" };
      expect(() => fx.hub().findViewerRequest(requestId)).toThrow(
        expect.objectContaining(refusal),
      );
      await expect(
        fx.hub().purgeRequestReason(requestId),
      ).rejects.toMatchObject(refusal);
    }
  } finally {
    fx.close();
  }
});

test("a decision records one request and no reason among its arguments", async () => {
  const fx = await openFixture();
  try {
    const record = (requestId: string, args = {}): ViewerWorkRecord => ({
      action: "hold",
      principalId: "viewer-human",
      principalKind: "human",
      key: requestId,
      payloadDigest: digestOf(requestId),
      requestId,
      requestRevision: 1,
      workId: "work-7",
      repoId: "sample/widgets",
      attempt: null,
      arguments: args,
      reason: null,
      outcome: {},
    });
    for (const records of [
      [record("one"), record("two")],
      [record("named", { reason: text })],
    ])
      await expect(
        fx.hub().decideViewerWork("direct", (rows) => {
          for (const one of records) rows.record(one);
          return { value: undefined, keep: true };
        }),
      ).rejects.toMatchObject({ code: "invalid-input" });
    expect(fx.entries).toHaveLength(0);
  } finally {
    fx.close();
  }
});

test("a database that still holds a reason among a request's arguments refuses to recover", async () => {
  const fx = await openFixture();
  try {
    const requestId = await ask(fx, "stop", text);
    const stored = fx.db
      .query<{ arguments: string }, []>("SELECT arguments FROM control_request")
      .get()?.arguments;
    const body = JSON.parse(stored ?? "");
    fx.db.run("UPDATE control_request SET arguments=?", [
      JSON.stringify({ ...body, args: { ...body.args, reason: text } }),
    ]);
    expect(requestId).toBeString();
    fx.hub()[Symbol.dispose]();
    const fence = await fx.anchor.readCoordinator(initial.instanceId);
    if (!fence.ok) throw new Error(fence.code);
    expect(
      await recoverHubStorage(fx.config, {
        log: fx.anchor,
        coordinator: fx.anchor,
        expectedFence: fence.value,
        reason: "reconcile",
      }),
    ).toEqual({ ok: false, code: "invalid-input" });
  } finally {
    fx.close();
  }
});
