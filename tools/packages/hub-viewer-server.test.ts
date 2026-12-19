import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import { runWatch } from "../../packages/harness/src/hub/watch.ts";
import { sha256 } from "../../packages/hub/src/core/viewer/authority.ts";
import type { WatchRecord } from "../../packages/protocol/src/contract/entry.ts";
import {
  frame,
  openFixture,
  post,
  retry,
  rpc,
  tokens,
  tool,
} from "./hub-viewer-fixture.ts";

test("feed and MCP share one durable keyed request across concurrent calls and reopen", async () => {
  const { path, database, listen, entries } = await openFixture();
  const server = listen(database);
  let reopened: Database | undefined;
  let restarted: ReturnType<typeof listen> | undefined;
  try {
    const [feed, mcp] = await Promise.all([
      post(
        server.url,
        "/feed/requests/retry",
        frame("work.retry", retry),
        tokens.cli,
      ),
      post(
        server.url,
        "/mcp",
        tool("hub_work_retry", {
          idempotencyKey: retry.idempotencyKey,
          expectedEvidenceRevision: 42,
          workId: retry.workId,
        }),
        tokens.mcp,
      ),
    ]);
    expect([feed.status, mcp.status]).toEqual([200, 200]);
    expect(feed.headers.get("cache-control")).toBe("no-store");
    const first = (await feed.json()) as {
      payload: { requestId: string; state: string };
    };
    const repeat = (await mcp.json()) as {
      result: { structuredContent: typeof first };
    };
    expect(repeat.result.structuredContent.payload.requestId).toBe(
      first.payload.requestId,
    );
    expect(first.payload.state).toBe("recorded");
    expect(entries).toHaveLength(1);
    await server.stop(true);
    database.close();
    reopened = new Database(join(path, "hub.sqlite"));
    restarted = listen(reopened);
    const replay = await post(
      restarted.url,
      "/feed/requests/retry",
      frame("work.retry", retry),
      tokens.cli,
    );
    expect(await replay.json()).toMatchObject({
      payload: { requestId: first.payload.requestId },
    });
    const conflict = await post(
      restarted.url,
      "/mcp",
      tool("hub_work_retry", { ...retry, expectedEvidenceRevision: 43 }),
      tokens.mcp,
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { data: { payload: { code: "key-reused" } } },
    });
    const changedWork = await post(
      restarted.url,
      "/feed/requests/retry",
      frame("work.retry", {
        ...retry,
        workId: "absent-work",
      }),
      tokens.cli,
    );
    expect(changedWork.status).toBe(409);
    expect(await changedWork.json()).toMatchObject({
      payload: { code: "key-reused" },
    });
    const status = await post(
      restarted.url,
      "/feed/requests/show",
      frame("request.show", { requestId: first.payload.requestId }),
      tokens.cli,
    );
    expect(await status.json()).toMatchObject({
      kind: "request.status",
      payload: { requestId: first.payload.requestId, state: "recorded" },
    });
    expect(entries).toHaveLength(1);
  } finally {
    if (restarted) await restarted.stop(true);
    await server.stop(true);
    reopened?.close();
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a narrowed grant resets a held watch before a scoped snapshot", async () => {
  const { path, database, listen, poll, replaceRepositories } =
    await openFixture({
      cliRepositories: ["sample/widgets", "sample/other"],
    });
  const server = listen(database);
  const controller = new AbortController();
  try {
    const connection = connectHub(
      { JIG_HUB_URL: server.url.origin, JIG_HUB_TOKEN: tokens.cli },
      controller.signal,
    );
    expect("client" in connection).toBe(true);
    if (!("client" in connection)) return;
    const output: WatchRecord[] = [];
    const watch = runWatch(
      connection.client,
      { startCursor: "fixture-cursor" },
      controller.signal,
      async (text) => {
        const records = text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as WatchRecord);
        output.push(...records);
        if (records.some((record) => record.kind === "watch.snapshot"))
          controller.abort();
      },
    );
    await poll.promise;
    replaceRepositories(["sample/widgets"]);
    expect(await watch).toBeUndefined();
    expect(output).toMatchObject([
      {
        kind: "watch.reset",
        payload: { reason: "grant-narrowed", grantRevision: 8 },
      },
      {
        kind: "watch.snapshot",
        payload: { grantRevision: 8, rows: [{ repoId: "sample/widgets" }] },
      },
    ]);
  } finally {
    controller.abort();
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a wider grant cannot restart a held watch with more visibility", async () => {
  const { path, database, listen, poll, replaceRepositories } =
    await openFixture({
      cliRepositories: ["sample/widgets", "sample/other"],
      initialRepositories: ["sample/widgets"],
    });
  const server = listen(database);
  try {
    const pending = post(
      server.url,
      "/feed/changes",
      frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
      tokens.cli,
    );
    await poll.promise;
    replaceRepositories(["sample/widgets", "sample/other"]);
    const changed = await pending;
    expect(changed.status).toBe(403);
    expect(await changed.json()).toMatchObject({
      payload: { code: "grant-changed" },
    });
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test.each([
  {
    verb: "issue",
    payload: {
      idempotencyKey: "issue-key",
      label: "CLI",
      tokenClass: "human-cli",
      capabilities: ["work.read"],
      repositories: ["sample/widgets"],
      ttlMs: 120_000,
    },
    proof: { origin: "https://viewer.invalid", "x-jig-csrf": "fixture-csrf" },
  },
  {
    verb: "refresh",
    payload: { idempotencyKey: "refresh-key", tokenId: "1".repeat(32) },
    proof: { origin: "https://viewer.invalid", "x-jig-csrf": "fixture-csrf" },
  },
  {
    verb: "revoke",
    payload: { idempotencyKey: "revoke-key", tokenId: "1".repeat(32) },
    proof: { authorization: `Bearer ${tokens.cli}` },
  },
])(
  "an expired $verb request cannot write tokens after entering the directory transaction",
  async ({ verb, payload, proof }) => {
    const { path, database, handler, holdNextWrite, records } =
      await openFixture();
    const fetch = handler(database);
    const before = [...records.values()];
    const pending = holdNextWrite();
    try {
      const controller = new AbortController();
      const reply = fetch(
        new Request(`https://viewer.invalid/feed/tokens/${verb}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...proof },
          body: JSON.stringify(frame(`viewer.token.${verb}`, payload)),
          signal: controller.signal,
        }),
      );
      await pending.entered.promise;
      controller.abort();
      const expired = await reply;
      expect(expired.status).toBe(504);
      pending.proceed.resolve();
      await pending.finished.promise;
      expect([...records.values()]).toEqual(before);
    } finally {
      pending.proceed.resolve();
      database.close();
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test("private MCP permits only generated tools and rejects personal writes by service credentials", async () => {
  const { path, database, listen, entries } = await openFixture();
  const server = listen(database);
  try {
    const noBearer = await post(server.url, "/mcp", rpc("tools/list"));
    expect(noBearer.status).toBe(401);
    const fromBrowser = await post(
      server.url,
      "/mcp",
      rpc("tools/list"),
      tokens.mcp,
      { origin: "https://viewer.invalid" },
    );
    expect(fromBrowser.status).toBe(403);
    const listed = await post(
      server.url,
      "/mcp",
      rpc("tools/list"),
      tokens.mcp,
    );
    const body = (await listed.json()) as {
      result: { tools: { name: string; inputSchema: unknown }[] };
    };
    expect(
      body.result.tools.find((item) => item.name === "hub_work_retry")
        ?.inputSchema,
    ).toMatchObject({
      additionalProperties: false,
      required: ["workId", "expectedEvidenceRevision", "idempotencyKey"],
    });
    const denied = await post(
      server.url,
      "/mcp",
      tool("hub_work_retry", retry),
      tokens.service,
    );
    expect(denied.status).toBe(403);
    for (const name of [
      "hub_answer",
      "browser.personal.write",
      "effect.consume",
    ]) {
      const result = await post(
        server.url,
        "/mcp",
        tool(name, {}),
        tokens.service,
      );
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ error: { code: -32602 } });
    }
    expect(entries).toHaveLength(0);
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("revoking a bearer aborts an in-flight poll before it can release rows", async () => {
  const { path, database, listen, poll, cancelled } = await openFixture();
  const server = listen(database);
  try {
    const pending = post(
      server.url,
      "/feed/changes",
      frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
      tokens.cli,
    );
    await poll.promise;
    const revoked = await post(
      server.url,
      "/feed/tokens/revoke",
      frame("viewer.token.revoke", {
        tokenId: "1".repeat(32),
        idempotencyKey: "revocation",
      }),
      tokens.cli,
    );
    expect(revoked.status).toBe(200);
    await cancelled.promise;
    const stopped = await pending;
    expect(stopped.status).toBe(401);
    const body = await stopped.text();
    expect(body).toContain("token-revoked");
    expect(body).not.toContain("hidden-work");
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("human tokens are secret-once and the rotation grace can revoke an orphaned replacement", async () => {
  const { path, database, listen, records } = await openFixture();
  const server = listen(database);
  const browser = {
    origin: "https://viewer.invalid",
    "x-jig-csrf": "fixture-csrf",
  };
  const issue = frame("viewer.token.issue", {
    idempotencyKey: "issue-key",
    label: "CLI",
    tokenClass: "human-cli",
    capabilities: ["work.read"],
    repositories: ["sample/widgets"],
    ttlMs: 120_000,
  });
  try {
    const missingCsrf = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      undefined,
      { origin: browser.origin },
    );
    expect(missingCsrf.status).toBe(403);
    const serviceIssue = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      tokens.service,
      browser,
    );
    expect(serviceIssue.status).toBe(403);
    const issued = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      undefined,
      browser,
    );
    expect(issued.status).toBe(200);
    const first = (
      (await issued.json()) as { payload: { token: string; tokenId: string } }
    ).payload;
    expect(records.get(first.tokenId)?.secretHash).toBe(
      await sha256(first.token),
    );
    expect(JSON.stringify([...records.values()])).not.toContain(first.token);
    const repeated = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      undefined,
      browser,
    );
    expect(repeated.status).toBe(409);
    expect(await repeated.text()).not.toContain(first.token);
    const rotated = await post(
      server.url,
      "/feed/tokens/refresh",
      frame("viewer.token.refresh", {
        tokenId: first.tokenId,
        idempotencyKey: "refresh-key",
        clientCorrelationId: "rotation-01",
      }),
      undefined,
      browser,
    );
    expect(rotated.status).toBe(200);
    const replacement = (
      (await rotated.json()) as { payload: { token: string; tokenId: string } }
    ).payload;
    const listed = await post(
      server.url,
      "/feed/tokens/list",
      frame("viewer.token.list", {}),
      first.token,
    );
    const list = await listed.text();
    expect(listed.status).toBe(200);
    expect(list).toContain("rotation-01");
    expect(list).not.toContain(replacement.token);
    const revoke = await post(
      server.url,
      "/feed/tokens/revoke",
      frame("viewer.token.revoke", {
        tokenId: replacement.tokenId,
        idempotencyKey: "revoke-key",
      }),
      first.token,
    );
    expect(revoke.status).toBe(200);
    for (const token of [first.token, replacement.token]) {
      const response = await post(
        server.url,
        "/feed/hello",
        frame("viewer.hello", { clientKind: "cli", protocolVersions: [1] }),
        token,
      );
      expect(response.status).toBe(401);
    }
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});
