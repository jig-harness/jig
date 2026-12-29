import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Expression, type ObjectExpression, parseSync } from "oxc-parser";
import { repoFiles } from "../../lib/files.ts";
import { githubApi } from "../../packages/dispatcher/src/publisher/forge.ts";
import { Unanswered } from "../../packages/dispatcher/src/publisher/problem.ts";
import { githubTracker } from "../../packages/dispatcher/src/publisher/tracker.ts";
import {
  readHttp,
  sendHttp,
} from "../../packages/harness/src/shared/outbound/http.ts";
import { jiraAuthorization } from "../../packages/harness/src/shared/tracker/jira/credential.ts";
import {
  httpTransport as jiraHttpTransport,
  JiraApiError,
} from "../../packages/harness/src/shared/tracker/jira/transport.ts";
import { linearFiles } from "../../packages/harness/src/shared/tracker/linear-attachments.ts";
import { LinearApiError } from "../../packages/harness/src/shared/tracker/linear-transport.ts";
import {
  NotionApi,
  NotionError,
} from "../../packages/harness/src/skills/reflect/lib/notion/api.ts";
import { createBindGitHubApi } from "../../packages/hub/src/program/bind-source-client.ts";
import {
  budgetGovernor,
  memoryBudgetStore,
} from "../../plugin/shared/outbound/budget.ts";
import { budgetGovernorWith } from "../../plugin/shared/outbound/budget-governor.ts";
import { githubFetchTransport } from "../../plugin/shared/outbound/github-fetch.ts";
import { stopHolding } from "../../plugin/shared/outbound/hold.ts";
import { withLedgerWriter } from "../../plugin/shared/outbound/ledger.ts";
import { currentMs } from "../../plugin/shared/time.ts";

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly body: Buffer;
  readonly conn: number;
}

interface CutServer {
  readonly url: string;
  conns(): number;
  writes(): SeenRequest[];
  gets(): SeenRequest[];
  close(): void;
}

const noop = () => undefined;
const settlePool = () => Bun.sleep(15);
const openServers: CutServer[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  stopHolding();
  for (const s of openServers.splice(0)) s.close();
  for (const d of tempDirs.splice(0))
    rmSync(d, { recursive: true, force: true });
});

function parseHeaderLength(headerText: string): number {
  for (const line of headerText.split("\r\n").slice(1)) {
    const idx = line.indexOf(":");
    if (
      idx !== -1 &&
      line.slice(0, idx).trim().toLowerCase() === "content-length"
    )
      return Number.parseInt(line.slice(idx + 1).trim(), 10);
  }
  return 0;
}

/**
 * Local HTTP/1.1 server that keeps GET connections alive, reads every write's
 * full request (headers + Content-Length body), destroys the socket before
 * response headers on write #1, and answers 404 Not Found on any resend (#2+).
 */
async function startCutServer(getBody = "{}"): Promise<CutServer> {
  let connCount = 0;
  let writeCount = 0;
  const requests: SeenRequest[] = [];
  const sockets = new Set<Socket>();
  const getBuf = Buffer.from(getBody);
  const notFoundBuf = Buffer.from(
    JSON.stringify({ message: "Not Found", errorMessages: ["not found"] }),
  );

  const server: Server = createServer((socket) => {
    const conn = ++connCount;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", noop);

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([
        buf,
        typeof chunk === "string" ? Buffer.from(chunk) : chunk,
      ]);
      for (;;) {
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buf.subarray(0, headerEnd).toString("latin1");
        const [method = "", path = "/"] = (
          headerText.split("\r\n")[0] ?? ""
        ).split(" ");
        const total = headerEnd + 4 + parseHeaderLength(headerText);
        if (buf.length < total) return;
        const body = Buffer.from(buf.subarray(headerEnd + 4, total));
        buf = buf.subarray(total);
        requests.push({ method, path, body, conn });

        if (method === "GET") {
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${getBuf.length}\r\nConnection: keep-alive\r\n\r\n`,
          );
          socket.write(getBuf);
          continue;
        }
        writeCount += 1;
        if (writeCount === 1) {
          socket.destroy();
          return;
        }
        socket.write(
          `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${notFoundBuf.length}\r\nConnection: close\r\n\r\n`,
        );
        socket.end(notFoundBuf);
        return;
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string")
    throw new Error("expected TCP address");

  const handle: CutServer = {
    url: `http://127.0.0.1:${addr.port}`,
    conns: () => connCount,
    writes: () => requests.filter((r) => r.method !== "GET"),
    gets: () => requests.filter((r) => r.method === "GET"),
    close: () => {
      server.close();
      for (const s of sockets) s.destroy();
      server.unref();
    },
  };
  openServers.push(handle);
  return handle;
}

/** Rewrite only the origin to the local server while passing `init` untouched to real `fetch`. */
function rewriteOrigin(fromOrigin: string, toOrigin: string): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (!raw.startsWith(fromOrigin))
      throw new Error(`unexpected host in test: ${raw}`);
    return fetch(`${toOrigin}${raw.slice(fromOrigin.length)}`, init);
  }) as typeof fetch;
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

async function assertGetReuse(
  getBody: string,
  runTwoGets: (url: string) => Promise<void>,
): Promise<void> {
  const srv = await startCutServer(getBody);
  await runTwoGets(srv.url);
  expect(srv.gets()).toHaveLength(2);
  expect(srv.conns()).toBe(1);
}

describe("keepalive only for GET prevents Bun fetch PUT/DELETE resends", () => {
  test("jira/transport.ts sends DELETE and PUT once on cut reused connection, reuses GET connections", async () => {
    const makeJira = (url: string) =>
      jiraHttpTransport(
        url,
        jiraAuthorization({ kind: "bearer", token: "test-token" }),
        fetch,
        budgetGovernor(memoryBudgetStore()),
      );

    await withLedgerWriter(noop, async () => {
      const delSrv = await startCutServer('{"accountId":"a1"}');
      const delTx = makeJira(delSrv.url);
      await delTx({ method: "GET", path: "myself" });
      expect(delSrv.conns()).toBe(1);
      await settlePool();
      const delErr = await captureError(() =>
        delTx({ method: "DELETE", path: "issue/PROJ-1/comment/1" }),
      );
      expect(delSrv.writes()).toHaveLength(1);
      expect(delErr).toBeInstanceOf(JiraApiError);
      expect((delErr as JiraApiError).code).toBe("unreachable");
      expect((delErr as JiraApiError).sent).toBe(true);
      expect((delErr as JiraApiError).status).toBeNull();

      const putSrv = await startCutServer('{"accountId":"a1"}');
      const putTx = makeJira(putSrv.url);
      await putTx({ method: "GET", path: "myself" });
      expect(putSrv.conns()).toBe(1);
      await settlePool();
      const putErr = await captureError(() =>
        putTx({
          method: "PUT",
          path: "issue/PROJ-1",
          body: { fields: { summary: "Updated" } },
        }),
      );
      expect(putSrv.writes()).toHaveLength(1);
      expect(putSrv.writes()[0]?.body.toString("utf8")).toBe(
        JSON.stringify({ fields: { summary: "Updated" } }),
      );
      expect(putErr).toBeInstanceOf(JiraApiError);
      expect((putErr as JiraApiError).code).toBe("unreachable");
      expect((putErr as JiraApiError).sent).toBe(true);

      await assertGetReuse('{"accountId":"a1"}', async (url) => {
        const tx = makeJira(url);
        await tx({ method: "GET", path: "myself" });
        await settlePool();
        await tx({ method: "GET", path: "myself" });
      });
    });
  });

  test("dispatcher/publisher/forge.ts sends DELETE and PUT once on cut reused connection, reuses GET connections", async () => {
    const delSrv = await startCutServer('{"id":42}');
    const delApi = githubApi(delSrv.url, "acme/repo", () => "test-token");
    await delApi.ask("/issues/42");
    expect(delSrv.conns()).toBe(1);
    await settlePool();
    const delErr = await captureError(() =>
      delApi.ask("/issues/42/labels/jig%3Aready", undefined, "DELETE"),
    );
    expect(delSrv.writes()).toHaveLength(1);
    expect(delErr).toBeInstanceOf(Unanswered);

    const closeSrv = await startCutServer(
      JSON.stringify({
        number: 42,
        state: "closed",
        labels: [{ name: "jig:ready" }],
        updated_at: "2026-12-29T00:00:00Z",
        html_url: "https://github.com/acme/repo/issues/42",
      }),
    );
    const tracker = githubTracker(
      closeSrv.url,
      "acme/repo",
      () => "test-token",
    );
    const closeErr = await captureError(() =>
      tracker.close("42", undefined, ["jig:ready"]),
    );
    expect(closeSrv.writes()).toHaveLength(1);
    expect(closeErr).toBeInstanceOf(Unanswered);

    const putSrv = await startCutServer('{"id":42}');
    const putApi = githubApi(putSrv.url, "acme/repo", () => "test-token");
    await putApi.ask("/issues/42");
    expect(putSrv.conns()).toBe(1);
    await settlePool();
    const putErr = await captureError(() =>
      putApi.ask("/pulls/42", { title: "Updated" }, "PUT"),
    );
    expect(putSrv.writes()).toHaveLength(1);
    expect(putSrv.writes()[0]?.body.toString("utf8")).toBe(
      JSON.stringify({ title: "Updated" }),
    );
    expect(putErr).toBeInstanceOf(Unanswered);

    await assertGetReuse('{"id":42}', async (url) => {
      const api = githubApi(url, "acme/repo", () => "test-token");
      await api.ask("/issues/42");
      await settlePool();
      await api.ask("/issues/42");
    });
  });

  test("linear-attachments.ts sends PUT once on cut reused connection, reuses GET connections", async () => {
    const putSrv = await startCutServer("warm");
    const files = linearFiles(
      "lin_api_test",
      rewriteOrigin("https://uploads.linear.app", putSrv.url),
    );
    await files.get("https://uploads.linear.app/warm");
    expect(putSrv.conns()).toBe(1);
    await settlePool();
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const err = await captureError(() =>
      files.put(
        "https://uploads.linear.app/blob-1",
        { "Content-Type": "application/octet-stream" },
        payload,
      ),
    );
    expect(putSrv.writes()).toHaveLength(1);
    expect(new Uint8Array(putSrv.writes()[0]?.body ?? [])).toEqual(payload);
    expect(err).toBeDefined();
    expect(err).not.toBeInstanceOf(LinearApiError);

    await assertGetReuse("file-bytes", async (url) => {
      const getFiles = linearFiles(
        "lin_api_test",
        rewriteOrigin("https://uploads.linear.app", url),
      );
      await getFiles.get("https://uploads.linear.app/a");
      await settlePool();
      await getFiles.get("https://uploads.linear.app/b");
    });
  });

  test("plugin/shared/outbound/github-fetch.ts sends DELETE and PUT once on cut reused connection, reuses GET connections", async () => {
    const makeTx = (srvUrl: string) =>
      githubFetchTransport({
        fetch: rewriteOrigin("https://api.github.com", srvUrl),
        token: () => "test-token",
        credential: "github:test",
        record: noop,
        governor: budgetGovernorWith(memoryBudgetStore()),
        wait: () => Promise.resolve(),
      });
    const bounds = () => ({
      signal: new AbortController().signal,
      deadlineAt: currentMs() + 10_000,
    });

    for (const [method, path, body] of [
      ["DELETE", "repos/a/b/issues/1/labels/x", undefined],
      ["PUT", "repos/a/b/pulls/1/merge", { sha: "abc" }],
    ] as const) {
      const srv = await startCutServer('{"id":1}');
      const tx = makeTx(srv.url);
      expect(
        (
          await tx.rest({
            method: "GET",
            path: "repos/a/b/issues/1",
            ...bounds(),
          })
        ).ok,
      ).toBe(true);
      expect(srv.conns()).toBe(1);
      await settlePool();
      const res = await tx.rest({
        method,
        path,
        ...(body === undefined ? {} : { body }),
        ...bounds(),
      });
      expect(srv.writes()).toHaveLength(1);
      if (body !== undefined)
        expect(srv.writes()[0]?.body.toString("utf8")).toBe(
          JSON.stringify(body),
        );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.failure.code).toBe("unreachable");
        expect(res.failure.sent).toBe(true);
      }
    }

    await assertGetReuse('{"id":1}', async (url) => {
      const tx = makeTx(url);
      expect(
        (
          await tx.rest({
            method: "GET",
            path: "repos/a/b/issues/1",
            ...bounds(),
          })
        ).ok,
      ).toBe(true);
      await settlePool();
      expect(
        (
          await tx.rest({
            method: "GET",
            path: "repos/a/b/issues/1",
            ...bounds(),
          })
        ).ok,
      ).toBe(true);
    });
  });

  test("harness/shared/outbound/http.ts sends PUT once on cut reused connection, reuses GET connections", async () => {
    const readOnce = (
      url: string,
      governor: ReturnType<typeof budgetGovernor>,
    ) =>
      readHttp(
        {
          system: "webhook",
          operation: "read",
          url: `${url}/hook`,
          destination: "test hook",
          timeoutMs: 2000,
          governor,
        },
        "test-key",
        async (res) => {
          await res.text();
          return { ok: true, value: "ok" };
        },
      );

    await withLedgerWriter(noop, async () => {
      const putSrv = await startCutServer('{"ok":true}');
      const gov = budgetGovernor(memoryBudgetStore());
      expect((await readOnce(putSrv.url, gov)).ok).toBe(true);
      expect(putSrv.conns()).toBe(1);
      await settlePool();
      const res = await sendHttp({
        system: "webhook",
        operation: "put",
        url: `${putSrv.url}/hook`,
        destination: "test hook",
        method: "PUT",
        body: '{"step":1}',
        timeoutMs: 2000,
        governor: gov,
      });
      expect(putSrv.writes()).toHaveLength(1);
      expect(putSrv.writes()[0]?.body.toString("utf8")).toBe('{"step":1}');
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.failure.code).toBe("unreachable");

      await assertGetReuse('{"ok":true}', async (url) => {
        const getGov = budgetGovernor(memoryBudgetStore());
        expect((await readOnce(url, getGov)).ok).toBe(true);
        await settlePool();
        expect((await readOnce(url, getGov)).ok).toBe(true);
      });
    });
  });

  test("notion/api.ts sends DELETE once on cut reused connection, reuses GET connections", async () => {
    const delSrv = await startCutServer('{"object":"page","id":"p1"}');
    const api = new NotionApi({
      token: "test-token",
      base: delSrv.url,
      intervalMs: 0,
    });
    const failures: Array<string | null> = [];
    await withLedgerWriter(
      (e) => failures.push(e.failure ?? null),
      async () => {
        await api.request("GET", "/v1/pages/p1");
        expect(delSrv.conns()).toBe(1);
        await settlePool();
        const err = await captureError(() =>
          api.request("DELETE", "/v1/blocks/b1"),
        );
        expect(delSrv.writes()).toHaveLength(1);
        expect(err).toBeInstanceOf(NotionError);
        expect((err as NotionError).code).toBe(3);
        expect((err as NotionError).status).toBeNull();
        expect((err as NotionError).message).toContain("could not be reached");
        expect(failures).toEqual([null, "unreachable"]);
      },
    );

    await withLedgerWriter(noop, () =>
      assertGetReuse('{"object":"page","id":"p1"}', async (url) => {
        const getApi = new NotionApi({
          token: "test-token",
          base: url,
          intervalMs: 0,
        });
        await getApi.request("GET", "/v1/pages/p1");
        await settlePool();
        await getApi.request("GET", "/v1/pages/p1");
      }),
    );
  });

  test("hub/program/bind-source-client.ts sends DELETE and PUT once on cut reused connection, reuses GET connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-bind-keepalive-"));
    tempDirs.push(dir);
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "ghp_test_token\n");
    chmodSync(tokenFile, 0o600);
    const makeApi = (url: string) =>
      createBindGitHubApi({
        tokenFile,
        setting: "sources.github.tokenFile",
        nowMs: Date.now,
        fetch: rewriteOrigin("https://api.github.com", url),
      });
    const bounds = () => ({
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    });

    for (const [method, path, body] of [
      ["DELETE", "repos/a/b/issues/1/labels/x", undefined],
      ["PUT", "repos/a/b/contents/x", { message: "m" }],
    ] as const) {
      const srv = await startCutServer('{"id":1}');
      const api = makeApi(srv.url);
      expect(
        (await api.rest({ method: "GET", path: "repos/a/b", ...bounds() })).ok,
      ).toBe(true);
      expect(srv.conns()).toBe(1);
      await settlePool();
      const res = await api.rest({
        method,
        path,
        ...(body === undefined ? {} : { body }),
        ...bounds(),
      });
      expect(srv.writes()).toHaveLength(1);
      if (body !== undefined)
        expect(srv.writes()[0]?.body.toString("utf8")).toBe(
          JSON.stringify(body),
        );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.failure.code).toBe("unreachable");
    }

    await assertGetReuse('{"id":1}', async (url) => {
      const api = makeApi(url);
      expect(
        (await api.rest({ method: "GET", path: "repos/a/b", ...bounds() })).ok,
      ).toBe(true);
      await settlePool();
      expect(
        (await api.rest({ method: "GET", path: "repos/a/b", ...bounds() })).ok,
      ).toBe(true);
    });
  });

  // Catches in packages/ (non-app) & plugin/ files naming fetch/RequestInit/new Request: literal PUT/DELETE inits (incl. string keys, new Request, allowlisted files) without keepalive: false;
  // dynamic-method fetch/init objects without keepalive: false or <same method path> === "GET" (allowing ??/|| default on method); & 2nd-arg spread inits on fetch/fetchImpl/sendFetch/*.fetch/new Request (bare, signal, trailing) without trailing safe keepalive.
  // Not covered: spread inits on renamed fetch aliases, bare/helper init vars, computed keys, cross-file wrappers, post-init mutations, conditional spreads, & dynamic/spread inits in 5 allowlisted files.
  test("guardrail catches PUT/DELETE, unrelated GET keepalive, bare/signal fetch spreads & prior faults", () => {
    const root = resolve(import.meta.dir, "../..");
    const srcRe = /^(?:packages\/(?!app\/)[^/]+\/src\/|plugin\/).*\.ts$/;
    const skipRe = /(?:__tests__|fixtures)\/|\.(?:test|d)\.ts$/;
    const dynRe =
      /\/(?:hub\/client|sources\/http|gh-direct-fetch|local\/github|jira-atlassian)\.ts$/;
    const hits = repoFiles(root).filter((f) => {
      if (!srcRe.test(f) || skipRe.test(f)) return false;
      return guardFetch(f, readFileSync(join(root, f), "utf8"), dynRe.test(f));
    });
    expect(hits).toEqual([]);
    for (const c of [
      'const s = globalThis.fetch; s(u, { method: "DELETE", headers: {} })',
      'const s = globalThis.fetch; s(new Request(u, { method: "DELETE" }))',
      "fetch(u, { ...init, headers: {} })",
      "fetch(u, { ...init })",
      "fetch(u, { ...init, signal })",
      "new Request(u, { ...init })",
      "fetch(u, { keepalive: false, ...init })",
      'fetch(u, { method, keepalive: method !== "GET", headers: {} })',
      'fetch(u, { method, keepalive: otherMethod === "GET", headers: {} })',
      'const k = true; fetch(u, { method: "PUT", keepalive: k, headers: {} })',
      'fetch(u, { "method": "DELETE", headers: {} })',
      'fetch(u, { method, keepalive: "GET" === "GET", headers: {} })',
    ])
      expect(guardFetch("p.ts", c), c).toBe(true);
    expect(guardFetch("p.ts", 'fetch(u, { method: "PUT" })', true)).toBe(true);
    for (const c of [
      'fetch(u, { method: "PUT", keepalive: false })',
      "fetch(u, { ...init, keepalive: false })",
      'fetch(u, { method, keepalive: method.toUpperCase() === "GET", headers: {} })',
      'fetch(u, { method: r.method ?? "POST", keepalive: r.method === "GET", headers: {} })',
    ])
      expect(guardFetch("p.ts", c), c).toBe(false);
  });
});

const FETCH_RE =
  /(?<![-\w])(?:fetch(?:Impl)?|sendFetch|RequestInit)\b|new Request\(/;
const CALL_RE = /(?<![-\w])(?:fetch(?:Impl)?|sendFetch)\b/;
const SAFE_SP = /^(?:Conditional|Object)Expression$/;
const INIT_KEYS = ["headers", "signal", "redirect"];
const isGet = (n: Expression) =>
  n.type === "Literal" && String(n.value).toUpperCase() === "GET";
const isPutDel = (n?: Expression) =>
  n?.type === "Literal" && /^(?:PUT|DELETE)$/i.test(String(n.value));
const unwrap = (n?: Expression): Expression | undefined =>
  n && /^(?:Parenthesized|TSAs|TSSatisfies)Expression$/.test(n.type)
    ? unwrap((n as { expression: Expression }).expression)
    : n;
const mKey = (n: Expression | undefined, src: string, allowOr = false) => {
  let e = unwrap(n);
  if (allowOr && e?.type === "LogicalExpression" && e.operator !== "&&")
    e = unwrap(e.left);
  if (!e || e.type === "Literal") return "";
  const s = src.slice(e.start, e.end).replace(/\s+/g, "").replace(/\?\./g, ".");
  const b = s.replace(/\.to(?:Upper|Lower)Case\(\)$/, "");
  return /^(?:[$A-Za-z_][$\w]*\.)*[$A-Za-z_][$\w]*$/.test(b) ? b : "";
};
const readObj = (obj: ObjectExpression) => {
  const o: Record<string, Expression | undefined> = {};
  let sp = false;
  for (const p of obj.properties) {
    if (p.type === "SpreadElement") {
      if (SAFE_SP.test(unwrap(p.argument)?.type ?? "")) continue;
      sp = true;
      o.keepalive = undefined;
      if (!isPutDel(o.method)) o.method = undefined;
    } else if (p.key.type === "Literal") o[String(p.key.value)] = p.value;
    else if (!p.computed && p.key.type === "Identifier")
      o[p.key.name] = p.value;
  }
  return { o, sp };
};
function guardFetch(file: string, text: string, allowDyn = false) {
  if (!FETCH_RE.test(text)) return false;
  const inits = new Set<object>();
  let bad = false;
  const safeKa = (k?: Expression, m?: Expression, l?: boolean) => {
    if (k?.type === "Literal") return k.value === false;
    if (l || k?.type !== "BinaryExpression" || k.operator !== "===")
      return false;
    const mk = mKey(m, text, true);
    const r = isGet(k.left) ? k.right : isGet(k.right) ? k.left : undefined;
    return Boolean(mk) && mKey(r, text) === mk;
  };
  const badObj = (obj: ObjectExpression) => {
    const { o, sp } = readObj(obj);
    const m = o.method;
    const isLit = m?.type === "Literal";
    const dyn = inits.has(obj) ? sp || m : m && INIT_KEYS.some((k) => k in o);
    if (isLit ? !isPutDel(m) : allowDyn || !dyn) return false;
    return !safeKa(o.keepalive, m, isLit);
  };
  JSON.stringify(parseSync(file, text).program, (_, v) => {
    if (typeof v === "bigint") return 0;
    if (!v || typeof v !== "object") return v;
    const c = v.callee ? text.slice(v.callee.start, v.callee.end) : "";
    if ((v.type === "NewExpression" ? /(?:^|\.)Request$/ : CALL_RE).test(c)) {
      const a = unwrap(v.arguments?.[1]);
      if (a?.type === "ObjectExpression") inits.add(a);
    }
    bad ||= v.type === "ObjectExpression" && badObj(v);
    return v;
  });
  return bad;
}
