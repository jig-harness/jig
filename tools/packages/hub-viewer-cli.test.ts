import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  cliRequest,
  HUB_USAGE,
  parseHubArgs,
} from "../../packages/harness/src/hub/arguments.ts";
import {
  connectHub,
  type HubClient,
} from "../../packages/harness/src/hub/client.ts";
import { refuseUnnamed } from "../../packages/harness/src/hub/shown-target.ts";
import { reconnectDelay } from "../../packages/harness/src/hub/watch.ts";
import type {
  ViewerBatchReply,
  ViewerHelloReply,
  ViewerSnapshotReply,
  WatchRecord,
} from "../../packages/protocol/src/contract/entry.ts";

const now = 1_800_000_000_000;
const scope = {
  grantRevision: 7,
  grantExpiresAtMs: now + 60_000,
  scopeDigest: `sha256:${"a".repeat(64)}`,
  serverTimeMs: now,
};
const hello = {
  ...scope,
  instanceId: "test-hub",
  principalId: "viewer-1",
  principalKind: "human",
  fleetScope: "none",
  capabilities: ["work.read", "work.operate"],
} satisfies ViewerHelloReply["payload"];

function frame<T extends { kind: string; payload: unknown }>(
  kind: T["kind"],
  payload: T["payload"],
  replyTo: string,
) {
  return { kind, payload, replyTo, v: 1, id: "response" };
}

function fixture(
  respond: (
    path: string,
    value: Record<string, unknown>,
    id: string,
  ) => Response | Promise<Response>,
  helloPayload = () => hello,
) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      expect(request.headers.get("x-jig-work-run-facts")).toBe("1");
      const { payload, id } = (await request.json()) as {
        id: string;
        payload: Record<string, unknown>;
      };
      const { pathname } = new URL(request.url);
      if (pathname === "/feed/hello")
        return Response.json(
          frame<ViewerHelloReply>("viewer.hello", helloPayload(), id),
        );
      expect(request.headers.get("x-jig-instance-id")).toBe("test-hub");
      return respond(pathname, payload, id);
    },
  });
}

test("a held poll keeps the time remaining when the Hub produces its reply", async () => {
  let elapsedMs = 0;
  const serverTimeMs = () => now + elapsedMs;
  const grantExpiresAtMs = now + 1_100;
  const server = fixture(
    async (path, _payload, id) => {
      expect(path).toBe("/feed/changes");
      // Advance the Hub and client clocks together before stamping the poll.
      elapsedMs += 700;
      return Response.json(
        frame<ViewerBatchReply>(
          "viewer.batch",
          {
            ...scope,
            grantExpiresAtMs,
            serverTimeMs: serverTimeMs(),
            cursor: "live-cursor",
            streamSeq: 3,
            updates: [],
            removals: [],
          },
          id,
        ),
      );
    },
    () => ({ ...hello, grantExpiresAtMs, serverTimeMs: serverTimeMs() }),
  );
  try {
    const connection = connectHub(
      { JIG_HUB_URL: server.url.origin, JIG_HUB_TOKEN: "fixture-token" },
      new AbortController().signal,
      () => elapsedMs,
    );
    expect("client" in connection).toBe(true);
    if (!("client" in connection)) return;
    expect((await connection.client.hello()).ok).toBe(true);
    const result = await connection.client.call(
      "viewer.changes",
      cliRequest("viewer.changes", {
        cursor: "start-cursor",
        waitMs: 30_000,
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      expiresAt: 1_099,
      reply: { payload: { cursor: "live-cursor" } },
    });
  } finally {
    await server.stop(true);
  }
});

async function jig(url: URL, args: string[], expected: number, label: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${join(import.meta.dir, "../../packages/bunfig.toml")}`,
      join(import.meta.dir, "../../packages/harness/src/main.ts"),
      "hub",
      ...args,
    ],
    {
      env: { JIG_HUB_URL: url.origin, JIG_HUB_TOKEN: "fixture-token" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 4_000,
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, expected, label);
  return { stdout, stderr };
}

test("the harness sends a versioned operator request and distinguishes its receipt from completion", async () => {
  const request = {
    workId: "work-7",
    expectedEvidenceRevision: 42,
    idempotencyKey: "retry-work-7",
  };
  const row = {
    workId: "work-7",
    repoId: "sample/widgets",
    state: "blocked",
    evidenceRevision: 42,
    updatedAtMs: now,
    blockerKinds: ["hold"],
    attempt: 3,
    holds: [
      { holdId: "hold:1f", kind: "hold", placedBy: "viewer", placedAtMs: now },
    ],
  };
  const sent: string[] = [];
  const server = fixture((path, payload, id) => {
    if (path.endsWith("/show"))
      return Response.json(
        frame("work.show", { ...scope, row, activeAttempt: null }, id),
      );
    sent.push(path);
    expect([path, payload]).toEqual(
      path.endsWith("/release")
        ? ["/feed/requests/release", { ...request, holdId: "hold-1" }]
        : ["/feed/requests/retry", { ...request, attempt: 3 }],
    );
    return Response.json(
      frame(
        "request.recorded",
        {
          grantRevision: scope.grantRevision,
          grantExpiresAtMs: scope.grantExpiresAtMs,
          serverTimeMs: scope.serverTimeMs,
          requestId: "request-9",
          requestRevision: 1,
          state: "recorded",
          recordedAtMs: now,
        },
        id,
      ),
    );
  });
  try {
    const args = [
      "work",
      "retry",
      "work-7",
      "--expected-revision",
      "42",
      "--key",
      "retry-work-7",
    ];
    // A command that names nothing is not sent. It says what there is to name.
    const unnamed = await jig(
      server.url,
      ["work", "release", ...args.slice(2)],
      5,
      "an unnamed release",
    );
    expect(unnamed.stderr).toContain("1 hold or stop is in force");
    expect(unnamed.stderr).toContain("--hold hold:1f  a hold by a person");
    const which = await jig(server.url, args, 2, "an unnamed retry");
    expect(which.stderr).toContain("The newest attempt is 3");
    // Standard output stays one JSON value for a program.
    const machine = await jig(
      server.url,
      ["work", "release", ...args.slice(2), "--json"],
      5,
      "an unnamed release by a program",
    );
    expect(JSON.parse(machine.stdout).payload.code).toBe("work-stopped");
    expect(machine.stderr).toContain("--hold hold:1f");
    const stops = await jig(
      server.url,
      [
        "work",
        "stop",
        "work-7",
        "--scope",
        "attempt",
        "--key",
        "k",
        "--reason",
        "r",
      ],
      2,
      "the stop of an unnamed attempt",
    );
    expect(stops.stderr).toContain("--attempt");
    expect(sent).toEqual([]);
    for (const format of ["--json", "--jsonl"]) {
      const { stdout } = await jig(
        server.url,
        [...args, "--attempt", "3", format],
        0,
        format,
      );
      expect(stdout.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(stdout)).toMatchObject({
        kind: "request.recorded",
        v: 1,
        payload: { requestId: "request-9", state: "recorded" },
      });
    }
    const release = [...args, "--hold", "hold-1", "--json"];
    release[1] = "release";
    await jig(server.url, release, 0, "a named hold");
    const invalid = await jig(
      server.url,
      ["work", "retry", "work-7", "--expected-revision", "42", "--json"],
      2,
      "missing stable key",
    );
    expect(JSON.parse(invalid.stdout)).toMatchObject({
      v: 1,
      payload: { code: "invalid-request" },
    });
  } finally {
    await server.stop(true);
  }
});

test("watch reloads an expired cursor and withholds an interrupted split batch on revocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "jig-viewer-watch-"));
  const saved = join(directory, "work.cursor");
  await writeFile(saved, "old-cursor\n");
  const observed: unknown[] = [];
  const server = fixture((path, payload, id) => {
    observed.push([path, payload]);
    if (path === "/feed/snapshot")
      return Response.json(
        frame<ViewerSnapshotReply>(
          "viewer.snapshot",
          {
            ...scope,
            cursor: "fresh-cursor",
            streamSeq: 10,
            page: {
              hasMore: false,
              nextCursor: null,
              limit: 200,
              totalEstimate: 0,
              watermarkRevision: 10,
            },
            rows: [],
            inbox: [],
            health: {
              quarantineActive: false,
              activeHosts: 0,
              degradedSources: [],
              escalatedEffects: 0,
            },
          },
          id,
        ),
      );
    if (payload.cursor === "old-cursor")
      return Response.json(
        frame(
          "error",
          { code: "cursor-expired", reason: "Cursor expired." },
          id,
        ),
        { status: 410 },
      );
    if (payload.partIndex === 2)
      return Response.json(
        frame("error", { code: "token-revoked", reason: "Token revoked." }, id),
        { status: 401 },
      );
    return Response.json(
      frame<ViewerBatchReply>(
        "viewer.batch",
        {
          ...scope,
          cursor: null,
          batchId: "1".repeat(32),
          batchPart: 1,
          batchTotal: 2,
          streamSeq: 11,
          updates: [],
          removals: ["withdrawn-work"],
        },
        id,
      ),
    );
  });
  try {
    const { stdout, stderr } = await jig(
      server.url,
      ["watch", "--repo", "sample/widgets", "--cursor-file", saved, "--jsonl"],
      3,
      "revoked watch",
    );
    const records = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as WatchRecord);
    expect(records.map((record) => record.kind)).toEqual([
      "watch.reset",
      "watch.snapshot",
    ]);
    expect(stderr).toContain("token-revoked");
    expect(observed).toEqual([
      ["/feed/changes", { cursor: "old-cursor", waitMs: 30_000 }],
      [
        "/feed/snapshot",
        { views: ["work"], repoFilter: "sample/widgets", limit: 200 },
      ],
      ["/feed/changes", { cursor: "fresh-cursor", waitMs: 30_000 }],
      [
        "/feed/changes",
        {
          cursor: "fresh-cursor",
          batchId: "1".repeat(32),
          partIndex: 2,
          waitMs: 0,
        },
      ],
    ]);
    await expect(readFile(saved, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await server.stop(true);
    await rm(directory, { force: true, recursive: true });
  }
});

test("a health check has no message, and nothing to name", async () => {
  const call = parseHubArgs(["health"]);
  if (call.kind !== "call") throw new Error(`health is ${call.kind}`);
  expect(call.request).toBeUndefined();
  expect(await refuseUnnamed(call, {} as HubClient)).toBeUndefined();
});

test("the usage text says what a stop and a hold do to a running agent", () => {
  expect(HUB_USAGE).toContain("A stop also ends an agent");
  expect(HUB_USAGE).toContain("A hold lets it finish");
});

test("a cancelled Hub call keeps cancellation separate from transport failure", async () => {
  const server = fixture(() =>
    Response.json(
      frame("error", { code: "hub-busy", reason: "busy" }, "response"),
    ),
  );
  try {
    const controller = new AbortController();
    const connection = connectHub(
      { JIG_HUB_URL: server.url.origin, JIG_HUB_TOKEN: "fixture-token" },
      controller.signal,
    );
    expect("client" in connection).toBe(true);
    if (!("client" in connection)) return;
    expect((await connection.client.hello()).ok).toBe(true);
    controller.abort();
    const result = await connection.client.call(
      "viewer.changes",
      cliRequest("viewer.changes", { cursor: "start-cursor", waitMs: 30_000 }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { payload: { code: "deadline-passed" } },
    });
  } finally {
    await server.stop(true);
  }
});

test("the CLI waits for a busy Hub that greets late", async () => {
  const late = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { id } = (await request.json()) as { id: string };
      await Bun.sleep(2_200);
      return Response.json(frame("viewer.hello", hello, id));
    },
  });
  try {
    const connection = connectHub(
      { JIG_HUB_URL: late.url.origin, JIG_HUB_TOKEN: "fixture-token" },
      new AbortController().signal,
    );
    if (!("client" in connection)) throw new Error("no connection");
    expect((await connection.client.hello()).ok).toBe(true);
  } finally {
    await late.stop(true);
  }
}, 10_000);

test("reconnect delays stay positive and bounded in attempts", () => {
  let retries = 0;
  for (;;) {
    const low = reconnectDelay(retries, () => 0);
    if (low === undefined) break;
    expect(low).toBeGreaterThanOrEqual(250);
    const high = reconnectDelay(retries, () => 1);
    expect(high).toBeLessThanOrEqual(10_000);
    expect(high).toBeGreaterThanOrEqual(low);
    if (retries === 0) expect(high).toBeGreaterThan(low);
    retries++;
    expect(retries).toBeLessThan(100);
  }
  expect(retries).toBeGreaterThan(0);
});
