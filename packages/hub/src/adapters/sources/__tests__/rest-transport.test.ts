import { describe, expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../../core/__tests__/harness.ts";
import {
  type GovernedSource,
  type RestPage,
  startRead,
} from "../../../intake/read.ts";
import { startDeadline } from "../../../core/clock.ts";
import type { Fetch } from "../http.ts";
import { createRestTransport } from "../rest-transport.ts";

// A tracker of no kind the Hub knows, whose API is REST under a base path and
// which names the end of a spent quota as an instant, in a header of its own.
const BASE = "https://api.tracker.example/site/one";
const SUBJECT = {
  kind: "tracker",
  trackerInstanceId: "sample.one",
  trackerNamespace: "PROJ",
} as const;
const ISSUES = [
  { key: "PROJ-1", title: "First" },
  { key: "PROJ-2", title: "Second" },
];

type Answer = (url: URL) => Response | Promise<Response>;

const tracker: Answer = (url) => {
  if (url.pathname === "/site/one/search") {
    const from = Number(url.searchParams.get("from") ?? "0");
    return Response.json({
      issues: ISSUES.slice(from, from + 1),
      next: from + 1 < ISSUES.length ? String(from + 1) : null,
    });
  }
  const key = url.pathname.split("/").at(-1);
  const issue = ISSUES.find((each) => each.key === key);
  return issue ? Response.json(issue) : new Response(null, { status: 404 });
};

function open(first: Answer = tracker, token: string | null = "secret") {
  const governed = createHarness();
  const { clock, budget, store } = governed;
  let answer = first;
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch: Fetch = async (url, init) => {
    sent.push({ url, init });
    return await answer(new URL(url));
  };
  const transport = createRestTransport({
    fetch,
    clock: { ...clock, sleep: async () => "elapsed" as const },
    budget,
    store,
    requestId: () => uniqueRequestId("repeat"),
    key: TRACKER,
    base: BASE,
    probePath: "/me",
    authorization: () => (token === null ? undefined : `Bearer ${token}`),
    quotaReset: (headers) => {
      const at = headers.get("x-quota-ends");
      return at === null ? null : Temporal.Instant.from(at).epochMilliseconds;
    },
  });
  const source: GovernedSource<RestPage> = {
    governed,
    key: TRACKER,
    scope: {
      check: async () => ({ kind: "served", authorityGeneration: 1 }),
    },
    requestId: () => uniqueRequestId("read"),
    transport: transport.send,
    quotaResetAtMs: transport.quotaResetAtMs,
  };
  const read = (path: string, query?: RestPage["query"]) =>
    startRead(source, SUBJECT, undefined).page({
      operation: "SampleRead",
      path,
      ...(query ? { query } : {}),
    });
  return {
    governed,
    clock,
    sent,
    transport,
    read,
    answers: (next: Answer) => {
      answer = next;
    },
  };
}

describe("a REST source through the Hub's transport", () => {
  test("lists its issues page by page and reads one", async () => {
    const { read, sent } = open();
    const keys: string[] = [];
    let from: string | null = "0";
    while (from !== null) {
      const page = await read("/search", { project: "PROJ & co", from });
      if (!page.ok) throw new Error(page.failure.code);
      const { issues, next } = page.value.data as {
        issues: { key: string }[];
        next: string | null;
      };
      keys.push(...issues.map(({ key }) => key));
      from = next;
    }
    expect(keys).toEqual(["PROJ-1", "PROJ-2"]);
    expect(await read("/issue/PROJ-2")).toMatchObject({
      ok: true,
      value: { data: ISSUES[1], authorityGeneration: 1 },
    });
    expect(sent.map(({ url }) => url)).toEqual([
      `${BASE}/search?project=PROJ+%26+co&from=0`,
      `${BASE}/search?project=PROJ+%26+co&from=1`,
      `${BASE}/issue/PROJ-2`,
    ]);
    for (const { init } of sent) {
      expect(init).toMatchObject({ method: "GET", redirect: "manual" });
      expect(init.body).toBeUndefined();
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer secret",
      );
    }
  });

  test("an outage that a repeat does not end opens the source's breaker", async () => {
    const hub = open(() => new Response(null, { status: 503 }));
    expect(await hub.read("/issue/PROJ-1")).toMatchObject({
      ok: false,
      failure: { code: "server-fault" },
    });
    expect(hub.sent).toHaveLength(2);
    hub.answers(tracker);
    expect(await hub.read("/issue/PROJ-1")).toMatchObject({
      ok: false,
      failure: { code: "breaker-open", sent: false },
    });
    expect(hub.sent).toHaveLength(2);
  });

  test("a spent quota waits until the source's own header says, and opens no breaker", async () => {
    const hub = open();
    const endsAtMs = hub.clock.wallMs() + 90_000;
    hub.answers(
      () =>
        new Response(null, {
          status: 429,
          headers: {
            "x-quota-ends":
              Temporal.Instant.fromEpochMilliseconds(endsAtMs).toString(),
          },
        }),
    );
    const spent = {
      ok: false,
      failure: { code: "quota-wait", holdUntilAtMs: endsAtMs },
    };
    expect(await hub.read("/issue/PROJ-1")).toMatchObject(spent);
    hub.answers(tracker);
    // Every reader of the source waits for the one refusal.
    expect(await hub.read("/issue/PROJ-2")).toMatchObject(spent);
    const deadline = startDeadline(hub.clock, { allowancesMs: [1_000] });
    await hub.transport.probe({ deadline });
    expect(hub.sent).toHaveLength(1);
    await hub.clock.advance(90_000);
    expect(await hub.read("/issue/PROJ-2")).toMatchObject({ ok: true });
  });

  test("Retry-After goes before the header, and a refusal that names no time backs off", async () => {
    const hub = open(
      () =>
        new Response(null, { status: 429, headers: { "Retry-After": "7" } }),
    );
    const startedAtMs = hub.clock.wallMs();
    await hub.read("/issue/PROJ-1");
    expect(hub.transport.quotaResetAtMs()).toBe(startedAtMs + 7_000);
    hub.answers(() => new Response(null, { status: 429 }));
    let wait = 0;
    for (const least of [1_000, 2_000, 4_000]) {
      await hub.clock.advance(60_000);
      await hub.read("/issue/PROJ-1");
      const next = (hub.transport.quotaResetAtMs() ?? 0) - hub.clock.wallMs();
      expect(next).toBeGreaterThan(Math.max(wait, least));
      wait = next;
    }
  });

  test("a credential goes nowhere but under the source's own address", async () => {
    for (const path of [
      "/../two/issue/OTHER-1",
      "/%2e%2e/two/issue/OTHER-1",
      "/..\\two",
      "issue/PROJ-1",
      "@evil.example/x",
      ".evil.example/x",
      "/issue/PROJ-1#part",
      "/issue/PROJ-1?fields=all",
    ]) {
      const hub = open();
      expect(await hub.read(path)).toMatchObject({
        ok: false,
        failure: { code: "invalid-reply" },
      });
      expect(hub.sent).toEqual([]);
    }
  });

  test("a token that has ended sends nothing", async () => {
    const hub = open(tracker, null);
    expect(await hub.read("/issue/PROJ-1")).toMatchObject({
      ok: false,
      failure: { code: "access-missing" },
    });
    expect(hub.sent).toEqual([]);
  });

  test("the recovery check is one request to its own path", async () => {
    const hub = open(() => new Response(null, { status: 503 }));
    const deadline = startDeadline(hub.clock, { allowancesMs: [1_000] });
    expect(await hub.transport.probe({ deadline })).toMatchObject({
      kind: "remote-failure",
      cause: "server-fault",
    });
    expect(hub.sent.map(({ url }) => url)).toEqual([`${BASE}/me`]);
  });
});
