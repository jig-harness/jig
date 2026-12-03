import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import type { OutboundRequest } from "../outbound.ts";
import type { UnitContext } from "../unit.ts";
import type { HeldTarget } from "../world-operations.ts";
import { worldReader } from "../world-reader.ts";

const now = 1_800_000_000_000;
const at = new Date(now).toISOString();
const head = "a".repeat(40);
const context: UnitContext = {
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
};
const repository = "owner/project";
const partition = `repo:${repository}`;
const pull = {
  number: 7,
  updated_at: at,
  title: "Work",
  state: "open",
  draft: false,
  head: { sha: head },
  labels: [{ name: "drive" }],
};

test("a repository read publishes its open inventory and seeds each pull target", async () => {
  const calls: OutboundRequest[] = [];
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          return ok({ body: [pull], status: 304, notModified: true });
        },
      },
    },
    [],
  );
  const answer = await reader.read(context, {
    kind: "repo",
    target: "repo",
    active: false,
    partition,
  });
  expect(answer).toMatchObject({
    ok: true,
    value: {
      notModified: true,
      writes: [
        {
          target: "repo",
          facts: [{ fact: "openPulls", value: [7], version: now }],
        },
        { target: "pull:7", driveLabel: { value: true } },
      ],
    },
  });
  expect(calls).toMatchObject([
    { method: "GET", repository, conditional: true },
  ]);
});

test("revalidates every REST resource and reads threads only for an active pull with new REST observations", async () => {
  const calls: OutboundRequest[] = [];
  let reviewState = "APPROVED";
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql") {
            return ok({
              body: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: false },
                      nodes: [{ id: "thread", isResolved: true }],
                    },
                  },
                },
              },
              status: 200,
              notModified: false,
            });
          }
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = pull.labels;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/reviews?"))
            body = [{ id: 8, state: reviewState, submitted_at: at }];
          return ok({ body, status: 304, notModified: true });
        },
      },
    },
    [],
  );
  const input = { partition, target: "pull:7", kind: "pull" } as const;
  const inactive = await reader.read(context, { ...input, active: false });
  expect(inactive).toMatchObject({ ok: true, value: { notModified: true } });
  expect(
    calls.every((request) => request.method === "GET" && request.conditional),
  ).toBe(true);
  calls.length = 0;
  const active = await reader.read(context, { ...input, active: true });
  expect(active).toMatchObject({ ok: true });
  if (!active.ok) return;
  const written = active.value.writes[0];
  expect(written?.facts).toContainEqual({
    fact: "thread:thread",
    value: { resolved: true },
    version: now,
  });
  expect(calls.filter((request) => request.path === "/graphql")).toHaveLength(
    1,
  );
  const marker = written?.facts.find((fact) => fact.fact === "threadInventory");
  expect(marker?.value).toBeString();
  if (marker === undefined) return;
  const held: HeldTarget = {
    ...input,
    open: true,
    departed: false,
    confirmedAt: now,
    copiedAt: now,
    facts: { threadInventory: { ...marker, confirmedAt: now, copiedAt: now } },
  };
  calls.length = 0;
  await reader.read(context, { ...input, active: true, held });
  expect(calls.filter((request) => request.path === "/graphql")).toHaveLength(
    0,
  );
  reviewState = "CHANGES_REQUESTED";
  await reader.read(context, { ...input, active: true, held });
  expect(calls.filter((request) => request.path === "/graphql")).toHaveLength(
    1,
  );
});

test("Linear inventory pages use the full served queue and preserve source versions", async () => {
  const calls: OutboundRequest[] = [];
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          return ok({
            body: {
              issues: {
                pageInfo: { hasNextPage: true, endCursor: "next" },
                nodes: [
                  {
                    id: "123",
                    identifier: "ENG-1",
                    title: "Work",
                    updatedAt: at,
                    team: { key: "ENG" },
                    state: { id: "todo" },
                  },
                ],
              },
            },
            status: 200,
            notModified: false,
          });
        },
      },
    },
    ["ENG"],
  );
  expect(await reader.inventory(context, "ENG", "previous")).toMatchObject({
    ok: true,
    value: {
      next: "next",
      writes: [
        {
          target: "linear:123",
          placement: { scope: "ENG", departed: false, version: now },
          facts: [{ fact: "issue", value: { stateId: "todo" }, version: now }],
        },
      ],
    },
  });
  expect(calls).toMatchObject([
    {
      system: "linear",
      read: true,
      body: {
        query: expect.not.stringContaining("updatedAt:"),
        variables: { team: "ENG", after: "previous" },
      },
    },
  ]);
});
