// Scope: a GitHub rate limit on a publisher write counts as not applied. The
// publisher waits, looks at the destination again and makes the write once;
// every other refusal still goes to a person.
import { expect, test } from "bun:test";
import {
  publisherScratch,
  REPO,
  type PublisherScratch,
  type Throttle,
} from "./publisher-fixture.ts";
import {
  followupRequest,
  openPull,
  protecting,
  published,
  roundRequest,
} from "./publisher-rounds-fixture.ts";

type Answer = Omit<Throttle, "method" | "path" | "query">;

const LIMITS: readonly (readonly [string, Answer])[] = [
  ["a 429", { status: 429, headers: { "retry-after": "1" } }],
  [
    "a 403 of the spent primary limit",
    {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(
          Math.ceil(Temporal.Now.instant().epochMilliseconds / 1_000) + 60,
        ),
      },
    },
  ],
  [
    "a 403 of the secondary limit",
    { status: 403, message: "You have exceeded a secondary rate limit." },
  ],
];

/** The places of one write, and how many of it GitHub holds afterwards. */
type Write = readonly [
  string,
  Pick<Throttle, "method" | "path" | "query">,
  (host: PublisherScratch) => number,
];

const FOLLOWUP_WRITES: readonly Write[] = [
  [
    "a comment",
    { method: "POST", path: /\/issues\/7\/comments$/ },
    ({ forge }) => forge.issueComments.length,
  ],
  [
    "a new issue",
    { method: "POST", path: /^\/repos\/[^/]+\/[^/]+\/issues$/ },
    ({ forge }) => forge.issues.length - 1,
  ],
  [
    "a state change",
    { method: "PATCH", path: /\/issues\/7$/ },
    ({ forge }) =>
      forge.requests.filter(
        ({ method, path }) => method === "PATCH" && path.endsWith("/issues/7"),
      ).length - 1,
  ],
];

const cases = <T extends readonly unknown[]>(writes: readonly T[]) =>
  writes.flatMap((write) =>
    LIMITS.map(([limit, answer]) => [write[0], limit, write, answer] as const),
  );

test.each(cases(FOLLOWUP_WRITES))(
  "%s of a follow-up that GitHub refuses with %s is made once after the wait",
  async (_write, _limit, [, place, count], answer) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host);
    host.forge.throttled.push({ ...place, ...answer });
    expect(await host.start().publish(request)).toMatchObject(published);
    expect(host.forge.throttled).toEqual([]);
    expect(count(host)).toBe(1);
    expect(host.forge.issues[0]?.state).toBe("closed");
  },
);

test.each(LIMITS)(
  "a new pull request that GitHub refuses with %s is opened once after the wait",
  async (_limit, answer) => {
    await using host = publisherScratch();
    host.forge.throttled.push({ method: "POST", path: /\/pulls$/, ...answer });
    expect(
      await host
        .start({ settings: { approval: false } })
        .publish(host.request(host.propose(host.patch()))),
    ).toEqual(published);
    expect(host.forge.throttled).toEqual([]);
    expect(host.forge.pulls).toHaveLength(1);
    // The refused try cost nothing, and the next looked for the pull first.
    expect(host.effects.handOvers).toEqual([
      "git.push",
      "forge.write",
      "forge.write",
    ]);
  },
);

test.each<readonly [string, Answer]>([
  ...LIMITS,
  [
    "a GraphQL refusal for the limit",
    { status: 200, graphqlType: "RATE_LIMITED" },
  ],
])(
  "a review reply that GitHub refuses with %s is given once after the wait",
  async (_limit, answer) => {
    await using host = publisherScratch();
    const pull = openPull(host, protecting("README.md"));
    host.forge.throttled.push({
      method: "POST",
      path: /^\/graphql$/,
      query: "mutation JigReply",
      ...answer,
    });
    expect(
      await host
        .start({
          settings: { dashboardApproval: true, resolveThreads: [REPO] },
        })
        .publish(roundRequest(host, { ...pull, reply: true })),
    ).toEqual(published);
    expect(host.forge.throttled).toEqual([]);
    expect(host.forge.threadReplies).toHaveLength(1);
  },
);

const FORBIDDEN: Answer = {
  status: 403,
  message: "Resource not accessible by integration",
};

test("a 403 that names no rate limit on the pull request still goes to a person", async () => {
  await using host = publisherScratch();
  host.forge.throttled.push({ method: "POST", path: /\/pulls$/, ...FORBIDDEN });
  expect(
    await host
      .start({ settings: { approval: false } })
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual({
    state: "person",
    reason: expect.stringContaining("was refused: GitHub answered 403"),
  });
  expect(host.forge.pulls).toEqual([]);
});

test.each<readonly [string, number]>([
  ["a 403 that names no rate limit", 403],
  ["a 422", 422],
])(
  "%s on a follow-up's comment still goes to a person",
  async (_what, status) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host);
    host.forge.throttled.push({
      method: "POST",
      path: /\/issues\/7\/comments$/,
      ...FORBIDDEN,
      status,
    });
    expect(await host.start().publish(request)).toMatchObject({
      state: "person",
      reason: expect.stringContaining(`answered ${status}`),
    });
    expect(host.forge.issueComments).toEqual([]);
  },
);

/** The pauses the publisher makes, in the scratch host's clock, which starts
 * here and moves only while it waits. */
function pauses(host: ReturnType<typeof publisherScratch>) {
  const waits: number[] = [];
  let sinceMs = 1_800_000_000_000;
  host.onWait((_count, nowMs) => {
    waits.push(nowMs - sinceMs);
    sinceMs = nowMs;
  });
  return waits;
}

test("a pull request that GitHub's limit refused for two minutes is asked again only after them", async () => {
  await using host = publisherScratch();
  host.forge.throttled.push({
    method: "POST",
    path: /\/pulls$/,
    status: 429,
    headers: { "retry-after": "120" },
  });
  const waits = pauses(host);
  expect(
    await host
      .start({ settings: { approval: false } })
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);
  const tries = host.forge.requests.filter(
    ({ method, path }) => method === "POST" && path.endsWith("/pulls"),
  );
  expect(tries).toHaveLength(2);
  // The pause between the refused try and the next is the asked wait.
  expect(waits).toEqual([expect.any(Number)]);
  expect(waits[0]).toBeGreaterThanOrEqual(120_000);
});

test("a review reply GitHub's GraphQL limit refused for two minutes is given only after them", async () => {
  await using host = publisherScratch();
  const pull = openPull(host, protecting("README.md"));
  host.forge.throttled.push({
    method: "POST",
    path: /^\/graphql$/,
    query: "mutation JigReply",
    status: 200,
    graphqlType: "RATE_LIMITED",
    headers: { "retry-after": "120" },
  });
  const waits = pauses(host);
  expect(
    await host
      .start({ settings: { dashboardApproval: true, resolveThreads: [REPO] } })
      .publish(roundRequest(host, { ...pull, reply: true })),
  ).toEqual(published);
  expect(host.forge.threadReplies).toHaveLength(1);
  expect(waits).toEqual([expect.any(Number)]);
  expect(waits[0]).toBeGreaterThanOrEqual(120_000);
});

test("a pull request refused for a limit that names no wait is asked again after a minute at the earliest", async () => {
  await using host = publisherScratch();
  host.forge.throttled.push({
    method: "POST",
    path: /\/pulls$/,
    status: 403,
    message: "You have exceeded a secondary rate limit.",
  });
  const waits = pauses(host);
  expect(
    await host
      .start({ settings: { approval: false } })
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);
  expect(host.forge.pulls).toHaveLength(1);
  expect(waits).toEqual([expect.any(Number)]);
  expect(waits[0]).toBeGreaterThanOrEqual(60_000);
});
