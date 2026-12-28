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
import { createRestTransport, UnsafeSourceAddress } from "../rest-transport.ts";

// The address is the one the harness registers for its key.
// A tracker of no kind the Hub knows, whose API is REST under a base path and
// which names the end of a spent quota as an instant, in a header of its own.
const BASE = "https://tracker.internal.example/graphql";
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
  if (url.pathname === "/graphql/search") {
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
  const options = {
    fetch,
    clock: { ...clock, sleep: async () => "elapsed" as const },
    budget,
    store,
    requestId: () => uniqueRequestId("repeat"),
    key: TRACKER,
    base: BASE,
    probePath: "/me",
    authorization: () => (token === null ? undefined : `Bearer ${token}`),
    quotaReset: (headers: Headers) => {
      const at = headers.get("x-quota-ends");
      return at === null ? null : Temporal.Instant.from(at).epochMilliseconds;
    },
    longestWaitMs: 86_400_000,
  };
  const transport = createRestTransport(options);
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
    options,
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
    await hub.transport.probe({ destination: BASE, deadline });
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
    expect(
      await hub.transport.probe({ destination: BASE, deadline }),
    ).toMatchObject({
      kind: "remote-failure",
      cause: "server-fault",
    });
    expect(hub.sent.map(({ url }) => url)).toEqual([`${BASE}/me`]);
  });

  test("the credential goes only to the address registered for the key", async () => {
    const hub = open();
    const deadline = startDeadline(hub.clock, { allowancesMs: [1_000] });
    for (const destination of [
      "https://other.example",
      "http://tracker.internal.example/graphql",
      "https://tracker.internal.example",
    ])
      expect(
        await hub.transport.send({
          operation: "SampleRead",
          path: "/issue/PROJ-1",
          destination,
          deadline,
        }),
      ).toEqual({ kind: "refused", code: "invalid-reply", unsent: true });
    expect(
      await hub.transport.probe({
        destination: "https://other.example",
        deadline,
      }),
    ).toEqual({ kind: "cancelled" });
    expect(hub.sent).toEqual([]);
  });

  test("an address or a recovery path that is not safe is refused when built", () => {
    const { options } = open();
    for (const base of [
      "http://127.0.0.1",
      "https://user@tracker.internal.example",
      "https://:word@tracker.internal.example",
      "https://tracker.internal.example/",
      "https://tracker.internal.example?a=b",
      "https://tracker.internal.example/a/../b",
      "nowhere",
    ])
      expect(() => createRestTransport({ ...options, base })).toThrow(
        UnsafeSourceAddress,
      );
    for (const probePath of ["/../two/me", "me", "/me?all=1"])
      expect(() => createRestTransport({ ...options, probePath })).toThrow(
        UnsafeSourceAddress,
      );
  });

  test("a request that is not sent costs none of the budget", async () => {
    const hub = open(() => new Response(null, { status: 429 }));
    const deadline = startDeadline(hub.clock, { allowancesMs: [1_000] });
    const send = (path: string) =>
      hub.transport.send({
        operation: "SampleRead",
        path,
        destination: BASE,
        deadline,
      });
    expect(await send("/../two")).toMatchObject({ unsent: true });
    // The first is answered by the source, and the second is held back here.
    expect(await send("/issue/PROJ-1")).not.toHaveProperty("unsent");
    expect(await send("/issue/PROJ-1")).toMatchObject({
      code: "quota-wait",
      unsent: true,
    });
    expect(hub.sent).toHaveLength(1);
  });

  test("a named wait of several hours is kept, up to the longest of the kind", async () => {
    for (const [hours, kept] of [
      [5, 5],
      [48, 24],
    ] as const) {
      const hub = open(
        () =>
          new Response(null, {
            status: 429,
            headers: { "Retry-After": String(hours * 3_600) },
          }),
      );
      await hub.read("/issue/PROJ-1");
      expect(hub.transport.quotaResetAtMs()).toBe(
        hub.clock.wallMs() + kept * 3_600_000,
      );
    }
  });

  test("a read that is not sent gets its charge back", async () => {
    const ended = open(tracker, null);
    await ended.read("/issue/PROJ-1");
    expect(ended.governed.budget.charged()).toBe(0);

    const spent = open(() => new Response(null, { status: 429 }));
    await spent.read("/../two");
    expect(spent.governed.budget.charged()).toBe(0);
    await spent.read("/issue/PROJ-1");
    expect(spent.governed.budget.charged()).toBe(1);
    await spent.read("/issue/PROJ-1");
    expect(spent.governed.budget.charged()).toBe(1);
    expect(spent.sent).toHaveLength(1);
  });

  test("a recovery check that is not sent does not show that the source answers", async () => {
    const ended = open(tracker, null);
    const spent = open(() => new Response(null, { status: 429 }));
    const check = (hub: typeof spent) =>
      hub.transport.probe({
        destination: BASE,
        deadline: startDeadline(hub.clock, { allowancesMs: [1_000] }),
      });
    expect(await check(ended)).toEqual({ kind: "cancelled" });
    // The refusal itself is an answer. The next check is held back here.
    expect(await check(spent)).toEqual({ kind: "success" });
    expect(await check(spent)).toEqual({ kind: "cancelled" });
    expect(spent.sent).toHaveLength(1);
  });

  test("a quota header that cannot be read names no time, and is no outage", async () => {
    const hub = open(
      () =>
        new Response(null, {
          status: 429,
          headers: { "x-quota-ends": "soon" },
        }),
    );
    expect(await hub.read("/issue/PROJ-1")).toMatchObject({
      ok: false,
      failure: { code: "quota-wait" },
    });
    expect(hub.sent).toHaveLength(1);
    expect(hub.transport.quotaResetAtMs()).toBeGreaterThan(hub.clock.wallMs());
  });

  test("breaker-isolated reads still share the site quota hold on 429 without Retry-After unless isolateQuota is set", async () => {
    const shared = open(() => new Response(null, { status: 429 }));
    const deadline = startDeadline(shared.clock, { allowancesMs: [1_000] });
    expect(
      await shared.transport.send({
        operation: "SampleRead",
        path: "/issue/PROJ-1",
        destination: BASE,
        deadline,
        isolated: true,
        singleAttempt: true,
      }),
    ).toMatchObject({ kind: "refused", code: "quota-wait" });
    expect(shared.transport.quotaResetAtMs()).toBeGreaterThan(
      shared.clock.wallMs(),
    );
    expect(
      await shared.transport.send({
        operation: "SampleRead",
        path: "/issue/PROJ-2",
        destination: BASE,
        deadline,
      }),
    ).toMatchObject({ kind: "refused", code: "quota-wait", unsent: true });
    expect(shared.sent).toHaveLength(1);

    const offer = open(() => new Response(null, { status: 429 }));
    const offerDeadline = startDeadline(offer.clock, { allowancesMs: [1_000] });
    expect(
      await offer.transport.send({
        operation: "SampleRead",
        path: "/issue/PROJ-1",
        destination: BASE,
        deadline: offerDeadline,
        isolated: true,
        isolateQuota: true,
      }),
    ).toMatchObject({ kind: "refused", code: "quota-wait" });
    expect(offer.transport.quotaResetAtMs()).toBeUndefined();
  });
});
