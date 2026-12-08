import { afterEach, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import type { MetricSample } from "../observability.ts";
import type { OutboundRequest } from "../outbound.ts";
import { repositoryPartition } from "../partitions.ts";
import { METRIC } from "../signals.ts";
import { runUnit } from "../unit.ts";
import { DETAILS_MAX_AGE_MS } from "../world-details.ts";
import { readWorldTargets } from "../world-operations.ts";
import { worldReader } from "../world-reader.ts";
import { refreshWorld } from "../world-refresh.ts";
import { pullDetailsAnswer, repositoryAnswer } from "./fake-ports.ts";
import { type IntakeHarness, intakeHarness } from "./webhook-harness.ts";

const REPO = repositoryPartition("acme/widgets");
const HEAD = "a".repeat(40);
const HOUR = 60 * 60 * 1000;
const RETENTION = 7 * 24 * HOUR;
let harness: IntakeHarness;
afterEach(() => harness.close());

/** The pass results of the world checks each sweep reported, in order. */
function recordChecks(): string[] {
  const results: string[] = [];
  const { observability } = harness.ports;
  const emit = observability.metric;
  observability.metric = (context, sample: MetricSample) => {
    if (sample.name === METRIC.worldChecks)
      results.push(`${sample.labels?.pass}:${sample.labels?.result}`);
    return emit(context, sample);
  };
  return results;
}

function sweep(
  reader: ReturnType<typeof worldReader>,
  target: string,
  kind: "pull" | "repo",
) {
  const { ports } = harness;
  return runUnit(ports, { name: "test-sweep", timeoutMs: 10_000 }, (context) =>
    refreshWorld(ports, reader, context, REPO, target, kind, true),
  );
}

/** A repository as GitHub embeds it under a pull request's base and head. */
function embeddedRepository(
  pushedAt: number,
  openIssues: number,
  size: number,
) {
  return {
    id: 99,
    full_name: "acme/widgets",
    pushed_at: isoFromMs(pushedAt),
    updated_at: isoFromMs(pushedAt),
    open_issues_count: openIssues,
    open_issues: openIssues,
    size,
    stargazers_count: 3,
  };
}

function pullFixture() {
  const at = harness.ports.clock.now();
  const state = {
    title: "Work",
    pushedAt: at,
    openIssues: 4,
    size: 120,
    reviews: [] as unknown[],
  };
  const calls: OutboundRequest[] = [];
  const body = () => {
    const repo = embeddedRepository(
      state.pushedAt,
      state.openIssues,
      state.size,
    );
    return {
      number: 7,
      updated_at: isoFromMs(at),
      title: state.title,
      state: "open",
      draft: false,
      labels: [],
      head: { sha: HEAD, ref: "work", repo },
      base: { sha: "b".repeat(40), ref: "main", repo },
    };
  };
  const reader = worldReader(
    {
      clock: harness.ports.clock,
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql") return pullDetailsAnswer();
          let answer: unknown = [];
          if (request.path.endsWith("/pulls/7")) answer = body();
          if (request.path.includes("/check-runs?"))
            answer = { check_runs: [] };
          if (request.path.includes("/reviews?")) answer = state.reviews;
          // Every listing answers in full, as after a busted ETag or a cold
          // validator cache.
          return ok({ body: answer, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const graphql = () =>
    calls.filter((request) => request.path === "/graphql").length;
  return { state, reader, calls, graphql };
}

test("a sweep finds a pull request unchanged when only its repository's embedded metadata moved", async () => {
  harness = intakeHarness();
  const checks = recordChecks();
  const { state, reader, graphql } = pullFixture();
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(1);
  // A push elsewhere in the repository, an issue opened, the repository grown.
  harness.ports.advance(HOUR);
  state.pushedAt = harness.ports.clock.now();
  state.openIssues = 5;
  state.size = 140;
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(1);
  expect(checks).toEqual(["sweep:changed", "sweep:unchanged"]);
});

test("a sweep still reads the details of a pull request whose own facts or reviews moved", async () => {
  harness = intakeHarness();
  const checks = recordChecks();
  const { state, reader, graphql } = pullFixture();
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  harness.ports.advance(HOUR);
  state.reviews = [
    {
      id: 8,
      state: "APPROVED",
      submitted_at: isoFromMs(harness.ports.clock.now()),
    },
  ];
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(2);
  harness.ports.advance(HOUR);
  state.title = "Work, renamed";
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(3);
  expect(checks).toEqual(["sweep:changed", "sweep:changed", "sweep:changed"]);
});

test("a sweep reads an unmoved pull request's details again once they pass their age bound", async () => {
  harness = intakeHarness();
  const checks = recordChecks();
  const { reader, graphql } = pullFixture();
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  harness.ports.advance(DETAILS_MAX_AGE_MS - 1);
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(1);
  harness.ports.advance(1);
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(2);
  // The age runs from that read, and an unchanged answer is no drift.
  harness.ports.advance(HOUR);
  expect(await sweep(reader, "pull:7", "pull")).toEqual(ok(true));
  expect(graphql()).toBe(2);
  expect(checks).toEqual([
    "sweep:changed",
    "sweep:unchanged",
    "sweep:unchanged",
    "sweep:unchanged",
  ]);
});

function repositoryFixture(merges: { number: number; mergedAt: number }[]) {
  const reader = worldReader(
    {
      clock: harness.ports.clock,
      outbound: {
        call: async (_context, request) =>
          repositoryAnswer(request.path, {
            open: [],
            issues: [],
            closed: merges.map(({ number, mergedAt }) => ({
              number,
              state: "closed",
              draft: false,
              labels: [],
              title: `Merge ${number}`,
              head: { sha: HEAD },
              base: { ref: "main", sha: "b".repeat(40) },
              created_at: isoFromMs(mergedAt),
              updated_at: isoFromMs(mergedAt),
              merged_at: isoFromMs(mergedAt),
            })),
          }) ?? ok({ body: [], status: 200, notModified: false }),
      },
    },
    [],
  );
  return reader;
}

async function heldRepository() {
  const { ports } = harness;
  const held = await runUnit(
    ports,
    { name: "test-read", timeoutMs: 1000 },
    (context) =>
      ports.storage.run(context, REPO, readWorldTargets, {
        targets: ["repo"],
      }),
  );
  if (!held.ok) throw new Error(held.failure.reason);
  const facts = held.value[0]?.facts ?? {};
  return Object.fromEntries(
    Object.entries(facts).map(([name, fact]) => [name, fact.value]),
  );
}

test("sweeping an unchanged repository as the clock advances finds it unchanged and keeps its coverage", async () => {
  harness = intakeHarness();
  const checks = recordChecks();
  const start = harness.ports.clock.now();
  const reader = repositoryFixture([{ number: 5, mergedAt: start - HOUR }]);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  expect(await heldRepository()).toMatchObject({
    recentMerges: [5],
    mergesSince: start - RETENTION,
  });
  harness.ports.advance(HOUR);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  harness.ports.advance(HOUR);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  expect(checks).toEqual([
    "sweep:changed",
    "sweep:unchanged",
    "sweep:unchanged",
  ]);
  // Nothing merged since the first read's start: the listing still covers it.
  expect(await heldRepository()).toMatchObject({
    recentMerges: [5],
    mergesSince: start - RETENTION,
  });
});

test("a repository sweep moves its coverage's start when its merges move", async () => {
  harness = intakeHarness();
  const checks = recordChecks();
  const start = harness.ports.clock.now();
  const merges = [{ number: 5, mergedAt: start - HOUR }];
  const reader = repositoryFixture(merges);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  harness.ports.advance(HOUR);
  merges.push({ number: 6, mergedAt: harness.ports.clock.now() - 1 });
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  expect(await heldRepository()).toMatchObject({
    recentMerges: [5, 6],
    mergesSince: start + HOUR - RETENTION,
  });
  expect(checks).toEqual(["sweep:changed", "sweep:changed"]);
});

test("a repository sweep after the retention moves its coverage's start", async () => {
  harness = intakeHarness();
  const start = harness.ports.clock.now();
  const reader = repositoryFixture([]);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  // A read older than the retention cannot vouch for merges it predates.
  harness.ports.advance(RETENTION + HOUR);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  expect(await heldRepository()).toMatchObject({
    recentMerges: [],
    mergesSince: start + HOUR,
  });
});

test("a repository sweep moves its coverage's start when a merge ages out of the retention", async () => {
  harness = intakeHarness();
  const start = harness.ports.clock.now();
  const reader = repositoryFixture([{ number: 5, mergedAt: start - HOUR }]);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  harness.ports.advance(RETENTION - 2 * HOUR);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  expect(await heldRepository()).toMatchObject({
    recentMerges: [5],
    mergesSince: start - RETENTION,
  });
  harness.ports.advance(2 * HOUR);
  expect(await sweep(reader, "repo", "repo")).toEqual(ok(true));
  expect(await heldRepository()).toMatchObject({
    recentMerges: [],
    mergesSince: start,
  });
});
