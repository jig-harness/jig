// Scope: a pull request too large for one read. Each page takes the source a
// while, so a read ends in between, and the next one goes on from there.
import { describe, expect, test } from "bun:test";
import {
  createHarness,
  probeOk,
  probeRequest,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import {
  governedCall,
  runProbe,
} from "../../packages/hub/src/core/governed-call.ts";
import { createGithubReader } from "../../packages/hub/src/intake/index.ts";
import { FORGE, HEAD } from "./hub-intake-fixture.ts";
import {
  deliver,
  forbidden,
  list,
  openReads,
  outage,
  PULL,
  pullAnswer,
  pullData,
  pullRow,
  REFRESHED,
  refused,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";

const PER_PAGE = 2;
const BATCH = { ...PULL, target: '["pull",8]' };

/** A stand-in for GitHub whose pull has `pages` pages of review threads, and
 * `checkPages` of checks. A page takes `pageMs`. */
function forge({ pages = 5, checkPages = 1, pageMs = 4_000 } = {}) {
  const harness = createHarness({ capacity: 1_000 });
  const asked: string[] = [];
  const resolved = new Set<number>();
  const state = {
    pageMs,
    updatedAt: "2026-12-16T10:00:00Z",
    title: "Add a sample",
    conclusion: "SUCCESS",
    /** The checks that ended in another way, by their place in the list. */
    ended: {} as Record<number, string>,
    baseConclusion: "SUCCESS",
    isDraft: false,
    generation: 1,
    failing: undefined as ReturnType<typeof refused> | undefined,
    pages,
    reviewDecision: "REVIEW_REQUIRED",
    /** The errors next to a page that is not asked for again. */
    hidden: undefined as ReturnType<typeof forbidden> | undefined,
    /** What changes just before the pages are asked for again. */
    beforeReplay: undefined as (() => void) | undefined,
    beforeCheckReplay: undefined as (() => void) | undefined,
  };
  const part = <T>(
    cursor: unknown,
    count: number,
    size: number,
    node: (index: number) => T,
  ) => {
    const page = Number(cursor ?? 0);
    return list(
      Array.from({ length: size }, (_, index) => node(page * size + index)),
      page + 1 < count ? String(page + 1) : undefined,
    );
  };
  const threads = (cursor: unknown) => ({
    totalCount: state.pages * PER_PAGE,
    ...part(cursor, state.pages, PER_PAGE, (index) => ({
      id: `thread-${index}`,
      isResolved: resolved.has(index),
      comments: { totalCount: 1, nodes: [] },
    })),
  });
  const checks = (
    cursor: unknown,
    conclusion = state.conclusion,
    oid = HEAD,
  ) => ({
    target: {
      oid,
      statusCheckRollup: {
        contexts: part(cursor, checkPages, 1, (index) => ({
          __typename: "CheckRun",
          databaseId: index + 1,
          name: `gate-${index}`,
          isRequired: true,
          status: "COMPLETED",
          conclusion:
            (oid === HEAD ? state.ended[index] : undefined) ?? conclusion,
          checkSuite: { app: { slug: "sample" } },
        })),
      },
    },
  });
  const baseChecks = (cursor: unknown) =>
    checks(cursor, state.baseConclusion, pullData().baseRefOid);
  const pull = (variables: Readonly<Record<string, unknown>>, number = 7) =>
    pullData({
      number,
      title: state.title,
      isDraft: state.isDraft,
      reviewDecision: state.reviewDecision,
      updatedAt: state.updatedAt,
      mergeable: "MERGEABLE",
      headRef: checks(variables.checks),
      baseChecksRef: baseChecks(variables.baseChecks),
      baseRef: { target: { oid: pullData().baseRefOid, file: null } },
      reviewThreads: threads(variables.threads),
    });
  const enclosing = (fields: object, errors?: unknown) =>
    success(
      {
        repository: {
          databaseId: Number(REPOSITORY.repositoryId),
          nameWithOwner: "Example-Owner/Sample",
          owner: { databaseId: Number(REPOSITORY.ownerId) },
          ...fields,
        },
      },
      errors,
    );
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: {
      check: async () => ({
        kind: "served",
        authorityGeneration: state.generation,
      }),
    },
    governed: harness,
    key: TRACKER,
    requestId: () => uniqueRequestId("parts"),
    tracksReadiness: () => true,
    async transport({ operation, query, variables }) {
      const names = Object.keys(variables).filter((name) =>
        /^(threads|check)/.test(name),
      );
      const cursors = names
        .toSorted()
        .map((name) => variables[name] ?? "first")
        .join(" ");
      asked.push(`${operation.replace("JigPull", "")} ${cursors}`.trim());
      await harness.clock.advance(state.pageMs);
      if (state.failing) return state.failing;
      if (operation === "JigPullThreadReplay") state.beforeReplay?.();
      if (operation === "JigPullThreadReplay")
        return enclosing({
          pullRequest: {
            ...pull({}),
            ...Object.fromEntries(
              names.map((name) => [
                name.replace("threads", "threadPage"),
                threads(variables[name]),
              ]),
            ),
          },
        });
      if (operation === "JigPullCheckReplay") state.beforeCheckReplay?.();
      if (operation === "JigPullCheckReplay")
        return enclosing({
          pullRequest: {
            ...pull({}),
            ...Object.fromEntries(
              names.map((name) => [
                name.replace("check", "checkPage"),
                query.includes(`${name.replace("check", "checkPage")}: baseRef`)
                  ? baseChecks(variables[name])
                  : checks(variables[name]),
              ]),
            ),
          },
        });
      const aliases = [
        ...query.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g),
      ];
      return enclosing(
        aliases.length > 0
          ? Object.fromEntries(
              aliases.map(([, alias, number]) => [
                String(alias),
                pull({}, Number(number)),
              ]),
            )
          : { pullRequest: pull(variables, Number(variables.number)) },
        state.hidden,
      );
    },
  });
  return {
    state,
    asked,
    resolved,
    reader,
    clock: harness.clock,
    /** Wait out the hold an outage left, and let the recovery check pass. */
    async recover() {
      await harness.clock.advance(80_000);
      expect(
        (await runProbe(harness, probeRequest({ send: probeOk }))).ok,
      ).toBe(true);
    },
    /** Read the pull once, and say how it ended. */
    async read() {
      const before = asked.length;
      const answer = await reader.read(PULL);
      const facts =
        answer.ok && answer.value.kind === "found" ? answer.value : undefined;
      const read = facts?.reads[0];
      return {
        end: answer.ok ? "found" : answer.failure.code,
        asked: asked.slice(before),
        open:
          read?.kind === "forge"
            ? read.observation.unresolvedThreadCount
            : undefined,
        checks: facts?.pullReadiness?.checks?.length,
        failed: facts?.pullReadiness?.checks?.some(
          ({ status }) => status === "failed",
        ),
        base: facts?.pullReadiness?.baseChecks?.map(({ status }) => status),
        title: read?.kind === "forge" ? read.observation.title : undefined,
        coverage: facts?.coverage,
        isDraft: read?.kind === "forge" ? read.observation.isDraft : undefined,
        observedAtMs: read?.observation.observedAtMs,
      };
    },
  };
}

describe("a pull too large for one read is read in parts", () => {
  test("when a read runs out of time, and each part goes on from the last", async () => {
    const on = forge();
    expect(await on.read()).toMatchObject({
      end: "deadline-passed",
      asked: ["first", "1", "2"].map((page) => `Readiness first ${page}`),
    });
    on.state.pageMs = 2_000;
    const beganAtMs = on.clock.wallMs();
    const second = await on.read();
    expect(second).toMatchObject({
      end: "found",
      open: 5 * PER_PAGE,
      // What it says is as fresh as this read, which asked again.
      observedAtMs: beganAtMs,
    });
    expect(second.asked).toEqual([
      ...["2", "3", "4"].map((page) => `Readiness first ${page}`),
      "ThreadReplay first 1",
    ]);
  });

  // An outage holds the source until its recovery check passes.
  test.each([
    ["refused for now", refused("quota-wait"), "quota-wait"],
    ["could not be reached", outage, "unreachable"],
    [
      "failed on its side",
      { ...outage, cause: "server-fault" },
      "server-fault",
    ],
  ] as const)("after a page that the source %s", async (_, failing, end) => {
    const on = forge({ pageMs: 3_000 });
    expect((await on.read()).end).toBe("deadline-passed");
    on.state.failing = failing;
    expect((await on.read()).end).toBe(end);
    on.state.failing = undefined;
    if (failing.kind === "remote-failure") await on.recover();
    const last = await on.read();
    expect(last).toMatchObject({ end: "found", open: 5 * PER_PAGE });
    expect(last.asked).toHaveLength(3);
  });

  test("but not after an answer that is wrong", async () => {
    const on = forge({ pageMs: 3_000 });
    await on.read();
    on.state.failing = refused("invalid-reply");
    expect((await on.read()).end).toBe("invalid-reply");
    on.state.failing = undefined;
    on.state.pageMs = 1;
    expect((await on.read()).asked).toHaveLength(5);
  });

  test("however little each part gets", async () => {
    const on = forge({ pages: 4, pageMs: 6_000 });
    for (const page of ["first", "1", "2", "3"]) {
      const { end, asked } = await on.read();
      expect(end).toBe("deadline-passed");
      expect(asked[0]).toBe(`Readiness first ${page}`);
    }
    // Every page is there, and still each must hold in the read that ends it.
    on.state.pageMs = 4_500;
    expect(await on.read()).toMatchObject({
      end: "found",
      open: 4 * PER_PAGE,
      asked: ["Readiness first first", "ThreadReplay first 1 2 3"],
    });
  });

  test("and a list of checks as well", async () => {
    const on = forge({ pages: 1, checkPages: 5 });
    expect((await on.read()).end).toBe("deadline-passed");
    on.state.pageMs = 1_000;
    const second = await on.read();
    expect(second).toMatchObject({ end: "found", checks: 5 });
    expect(second.asked.slice(-2)).toEqual([
      expect.stringMatching(/^CheckReplay/),
      "ThreadReplay first",
    ]);
  });
});

describe("what an earlier part got does not stand for what is there now", () => {
  test("when a thread was resolved unseen", async () => {
    const on = forge();
    await on.read();
    on.state.pageMs = 1;
    on.resolved.add(0);
    expect((await on.read()).end).toBe("source-moved");
    expect(await on.read()).toMatchObject({
      end: "found",
      open: 5 * PER_PAGE - 1,
    });
  });

  test("when the pull changed", async () => {
    const on = forge();
    await on.read();
    on.state.pageMs = 1;
    on.state.updatedAt = "2026-12-16T11:00:00Z";
    on.state.title = "Another title";
    on.resolved.add(0);
    const second = await on.read();
    expect(second).toMatchObject({
      end: "found",
      title: "Another title",
      open: 5 * PER_PAGE - 1,
    });
    expect(second.asked.filter((ask) => ask.includes("Replay"))).toEqual([]);
  });

  test("when it changed after its last page was read", async () => {
    const on = forge({ pages: 2 });
    on.state.pageMs = 6_000;
    await on.read();
    await on.read();
    on.state.pageMs = 1;
    on.state.updatedAt = "2026-12-16T11:00:00Z";
    on.resolved.add(0);
    expect(await on.read()).toMatchObject({
      end: "found",
      open: 2 * PER_PAGE - 1,
      asked: ["Readiness first first", "Readiness first 1"],
    });
  });

  test("when it became a draft and its time of change stayed", async () => {
    const on = forge({ pages: 2, pageMs: 6_000 });
    await on.read();
    await on.read();
    on.state.pageMs = 1;
    on.state.isDraft = true;
    expect(await on.read()).toMatchObject({
      end: "found",
      isDraft: true,
      open: 2 * PER_PAGE,
      asked: ["Readiness first first", "ThreadReplay first 1"],
    });
  });

  test("when its last page of threads got another one behind it", async () => {
    const on = forge({ pages: 2, pageMs: 6_000 });
    await on.read();
    await on.read();
    on.state.pageMs = 1;
    on.state.pages = 3;
    expect((await on.read()).end).toBe("source-moved");
    expect(await on.read()).toMatchObject({ end: "found", open: 3 * PER_PAGE });
  });

  test.each([
    ["a draft", { isDraft: true }],
    ["one with another review decision", { reviewDecision: "APPROVED" }],
  ])("when it became %s at the end of the read", async (_, change) => {
    const on = forge();
    await on.read();
    on.state.pageMs = 1;
    on.state.beforeReplay = () => Object.assign(on.state, change);
    expect((await on.read()).end).toBe("source-moved");
    expect((await on.read()).end).toBe("found");
  });

  test("and what the source hides on a later page makes the read partial", async () => {
    const on = forge({ pages: 2, pageMs: 6_000 });
    await on.read();
    await on.read();
    on.state.pageMs = 1;
    on.state.hidden = forbidden("repository", "pullRequest", "author");
    expect(await on.read()).toMatchObject({
      end: "found",
      coverage: "partial",
    });
  });

  test("when a check ended: the checks are read again, the threads are not", async () => {
    const on = forge();
    await on.read();
    on.state.pageMs = 1;
    on.state.conclusion = "FAILURE";
    const second = await on.read();
    expect(second).toMatchObject({
      end: "found",
      failed: true,
      open: 5 * PER_PAGE,
    });
    // The page that did not fit comes first.
    expect(second.asked).toEqual([
      ...["2", "first", "2", "3", "4"].map((page) => `Readiness first ${page}`),
      "ThreadReplay first 1",
    ]);
  });

  test("and the threads stay when the read that takes them over is cut short", async () => {
    const on = forge({ pages: 3, pageMs: 6_000 });
    for (let page = 0; page < 3; page += 1) await on.read();
    on.state.conclusion = "FAILURE";
    expect((await on.read()).end).toBe("deadline-passed");
    on.state.pageMs = 1;
    expect(await on.read()).toMatchObject({
      end: "found",
      failed: true,
      open: 3 * PER_PAGE,
      asked: ["Readiness first first", "ThreadReplay first 1 2"],
    });
  });

  /** A pull whose second read gets every page, and then finds with its second
   * request for the checks what `change` did. */
  const movedAtTheEnd = async (
    change: (on: ReturnType<typeof forge>) => void,
  ) => {
    const on = forge({ checkPages: 2 });
    expect((await on.read()).end).toBe("deadline-passed");
    on.state.pageMs = 1;
    on.state.beforeCheckReplay = () => change(on);
    const second = await on.read();
    expect(second.end).toBe("source-moved");
    expect(second.asked).toEqual([
      ...["2", "3", "4"].map((page) => `Readiness first ${page}`),
      "CheckReplay first 1",
    ]);
    on.state.beforeCheckReplay = undefined;
    return on;
  };
  const PAGES = ["Readiness first first", "Readiness 1 first"];
  /** A failed check makes the checks of the base count too. */
  const FAILED_ANEW = [...PAGES, "CheckReplay first 1 first 1"];
  const PASSED_ANEW = [...PAGES, "CheckReplay first 1"];

  // The first page shows a change of the first check, and not of the second.
  test.each([0, 1])(
    "when only the second request for the checks shows that check %d ended",
    async (check) => {
      const on = await movedAtTheEnd(({ state }) => {
        state.ended[check] = "FAILURE";
      });
      expect(await on.read()).toMatchObject({
        end: "found",
        failed: true,
        checks: 2,
        open: 5 * PER_PAGE,
        asked: [...FAILED_ANEW, "ThreadReplay first 1 2 3 4"],
      });
    },
  );

  test("when the checks change in one read after the other", async () => {
    const on = await movedAtTheEnd(({ state }) => {
      state.ended[1] = "FAILURE";
    });
    on.state.beforeCheckReplay = () => {
      on.state.ended[1] = "SUCCESS";
    };
    expect(await on.read()).toMatchObject({
      end: "source-moved",
      asked: FAILED_ANEW,
    });
    expect(await on.read()).toMatchObject({
      end: "found",
      failed: false,
      asked: [...PASSED_ANEW, "ThreadReplay first 1 2 3 4"],
    });
  });

  test("and changing checks do not keep the threads longer than an hour", async () => {
    const on = await movedAtTheEnd(({ state }) => {
      state.ended[1] = "FAILURE";
    });
    await on.clock.advance(2_400_000);
    on.state.beforeCheckReplay = () => {
      on.state.ended[1] = "SUCCESS";
    };
    expect((await on.read()).asked).toEqual(FAILED_ANEW);
    on.state.beforeCheckReplay = undefined;
    await on.clock.advance(2_400_000);
    const last = await on.read();
    expect(last.end).toBe("found");
    expect(last.asked).toContain("Readiness first 4");
  });

  test.each([
    ["the source refuses its first page", { failing: refused("quota-wait") }],
    ["it takes the threads over", { pageMs: 6_000 }],
  ])("nor does a read that is cut short while %s", async (_, cut) => {
    const on = await movedAtTheEnd(({ state }) => {
      state.ended[1] = "FAILURE";
    });
    await on.clock.advance(2_400_000);
    Object.assign(on.state, cut);
    expect((await on.read()).end).not.toBe("found");
    Object.assign(on.state, { failing: undefined, pageMs: 1 });
    await on.clock.advance(2_400_000);
    const last = await on.read();
    expect(last.end).toBe("found");
    expect(last.asked).toContain("Readiness first 4");
  });

  test("when a thread was resolved while the checks changed: it starts over", async () => {
    const on = await movedAtTheEnd(({ state, resolved }) => {
      state.ended[1] = "FAILURE";
      resolved.add(0);
    });
    expect((await on.read()).end).toBe("source-moved");
    const last = await on.read();
    expect(last).toMatchObject({ end: "found", open: 5 * PER_PAGE - 1 });
    expect(last.asked).toContain("Readiness first 4");
  });

  test.each([
    ["became a draft", { isDraft: true }],
    ["changed", { updatedAt: "2026-12-16T11:00:00Z" }],
  ])(
    "when the pull %s next to its checks: it starts over",
    async (_, change) => {
      const on = await movedAtTheEnd(({ state }) => {
        state.ended[1] = "FAILURE";
        Object.assign(state, change);
      });
      const last = await on.read();
      expect(last).toMatchObject({ end: "found", failed: true });
      expect(last.asked).toContain("Readiness first 4");
    },
  );

  test("when a check of the base ended after the last page was read", async () => {
    const on = forge({ pages: 2, pageMs: 6_000 });
    on.state.conclusion = "FAILURE";
    on.state.baseConclusion = "FAILURE";
    await on.read();
    await on.read();
    on.state.pageMs = 1;
    on.state.baseConclusion = "SUCCESS";
    expect(await on.read()).toMatchObject({
      end: "found",
      failed: true,
      base: ["passed"],
      asked: ["Readiness first first", "ThreadReplay first 1"],
    });
  });

  test("when the repository came back under another authority", async () => {
    const on = forge();
    await on.read();
    on.state.pageMs = 1;
    on.state.generation = 2;
    const second = await on.read();
    expect(second).toMatchObject({ end: "found", open: 5 * PER_PAGE });
    expect(second.asked.filter((ask) => ask.includes("Replay"))).toEqual([]);
  });

  test("when an hour went by", async () => {
    const on = forge();
    await on.read();
    on.state.pageMs = 1;
    await on.clock.advance(3_600_000);
    const second = await on.read();
    expect(second.end).toBe("found");
    expect(second.asked).toHaveLength(5);
  });
});

test.each(["JigPullReadiness", "JigPullCheckReplay", "JigPullThreadReplay"])(
  "server faults on %s of one pull leave the other reads open",
  async (operation) => {
    const governed = createHarness({ capacity: 10 });
    const { clock, budget, store } = governed;
    const { send } = createGraphqlTransport({
      source: "github",
      key: TRACKER,
      token: () => "sample-token",
      requestId: () => uniqueRequestId("one-pull"),
      clock,
      budget,
      store,
      fetch: async (_url, init) =>
        String(init?.body).includes("JigIssues")
          ? Response.json({ data: { viewer: null } })
          : new Response(null, { status: 502 }),
    });
    const ask = async (name: string) => {
      const answer = governedCall(governed, {
        key: TRACKER,
        cost: 1,
        deadline: startDeadline(clock, { allowancesMs: [10_000] }),
        requestId: uniqueRequestId("one-pull"),
        send: ({ deadline }) =>
          send({
            operation: name,
            query: `query ${name} { viewer { login } }`,
            variables: {},
            destination: "https://api.github.com/graphql",
            deadline,
          }),
      });
      for (let step = 0; step < 4; step++) await clock.advance(500);
      return await answer;
    };
    expect(await ask(operation)).toMatchObject({ ok: false });
    expect(await ask("JigIssues")).toMatchObject({ ok: true });
  },
);

test("only the last twenty reads that were cut off are kept", async () => {
  const on = forge({ pages: 2, pageMs: 6_000 });
  for (let number = 1; number <= 21; number += 1)
    await on.reader.read({ ...PULL, target: `["pull",${number}]` });
  on.state.pageMs = 1;
  const goesOnWith = async (number: number) => {
    const before = on.asked.length;
    await on.reader.read({ ...PULL, target: `["pull",${number}]` });
    return on.asked[before];
  };
  expect(await goesOnWith(1)).toBe("Readiness first first");
  expect(await goesOnWith(2)).toBe("Readiness first 1");
});

test("a shared read of several pulls goes on with a kept part too", async () => {
  const on = forge();
  await on.read();
  on.state.pageMs = 1;
  const before = on.asked.length;
  const [first, other] = await on.reader.readPulls(REPOSITORY.repositoryId, [
    PULL,
    BATCH,
  ]);
  expect([first?.ok, other?.ok]).toEqual([true, true]);
  const asked = on.asked.slice(before);
  // One shared page, the three pages that the first pull lacked and the check
  // of its kept ones, and the four further pages of the other pull.
  expect(asked.filter((ask) => ask.startsWith("Batch"))).toHaveLength(1);
  expect(asked.filter((ask) => ask.startsWith("ThreadReplay"))).toHaveLength(1);
  expect(asked).toHaveLength(9);
});

test("the Hub keeps the facts of a pull that it read in parts", async () => {
  using reads = await openReads();
  let pageMs = 6_000;
  let reviewDecision = "REVIEW_REQUIRED";
  const threads = (cursor: unknown) =>
    cursor === null
      ? list([{ id: "one", isResolved: false }], "2")
      : list([{ id: "two", isResolved: false }]);
  reads.answer("JigPull", async ({ variables }) => {
    await reads.clock.advance(pageMs);
    return pullAnswer({
      reviewThreads: threads(variables.threads),
      reviewDecision,
    });
  });
  reads.answer("JigPullThreadReplay", () =>
    pullAnswer({ threadPage0: threads(null), reviewDecision }),
  );
  deliver(reads.storage);
  const pass = { limit: 10 };
  const passes = async () =>
    (await reads.refresher.refreshPending(PULL.partition, pass)).map(
      ({ result }) => result,
    );
  expect(await passes()).toMatchObject([
    { kind: "unread", reason: "deadline-passed" },
  ]);
  expect(pullRow(reads)).toBeUndefined();
  pageMs = 4_000;
  // This can change while the pull's own time of change stays.
  reviewDecision = "CHANGES_REQUESTED";
  // The gap that the first part left does not refuse the second one.
  expect(await passes()).toEqual([REFRESHED]);
  expect(pullRow(reads)).toMatchObject({
    unresolvedThreadCount: 2,
    approval: { decision: "changes-requested" },
  });
  expect(reads.requests.map(({ operation }) => operation)).toEqual([
    "JigPull",
    "JigPull",
    "JigPull",
    "JigPullThreadReplay",
  ]);
});
