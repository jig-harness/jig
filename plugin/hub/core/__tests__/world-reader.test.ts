import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { outboundFailure } from "../../../shared/outbound/failure.ts";
import { isoFromMs } from "../../../shared/time.ts";
import type {
  OutboundAnswer,
  OutboundOutcome,
  OutboundRequest,
} from "../outbound.ts";
import type { UnitContext } from "../unit.ts";
import type { HeldTarget } from "../world-operations.ts";
import { worldReader } from "../world-reader.ts";
import { worldReader as processWorldReader } from "../../process/world-reader.ts";
import {
  ledgerFromState,
  renderLedger,
} from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { freshState } from "../../../skills/drive-pr/scripts/lib/state/schema.ts";
import { MERGE_PAGES } from "../world-repository.ts";
import { repositoryAnswer } from "./fake-ports.ts";

const linearId = "01234567-89ab-cdef-0123-456789abcdef";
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

/** The details query's answer: `threads` (each id and whether it is resolved) and the issues `closing` names. */
function detailsAnswer(
  threads: { id: string; isResolved: boolean }[] = [],
  closing: { number: number; repository: { nameWithOwner: string } }[] = [],
): OutboundOutcome<OutboundAnswer> {
  return ok({
    body: {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads },
          closingIssuesReferences: {
            pageInfo: { hasNextPage: false },
            nodes: closing,
          },
        },
      },
    },
    status: 200,
    notModified: false,
  });
}

test("a repository read publishes its open inventory and seeds each pull target", async () => {
  const calls: OutboundRequest[] = [];
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path.includes("/pulls?state=open"))
            return ok({ body: [pull], status: 304, notModified: true });
          return (
            repositoryAnswer(request.path, { notModified: true }) ??
            ok({ body: [], status: 304, notModified: true })
          );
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
  expect(answer).toMatchObject({ ok: true, value: { notModified: true } });
  if (!answer.ok) return;
  const [repoWrite, pullWrite] = answer.value.writes;
  expect(repoWrite?.target).toBe("repo");
  expect(repoWrite?.facts).toContainEqual({
    fact: "openPulls",
    value: [7],
    version: now,
  });
  expect(pullWrite).toMatchObject({
    target: "pull:7",
    driveLabel: { value: true },
  });
  expect(calls.every((call) => call.method === "GET" && call.conditional)).toBe(
    true,
  );
});

test("revalidates every REST resource and reads threads on every active pull refresh", async () => {
  const calls: OutboundRequest[] = [];
  let reviewState = "APPROVED";
  let labels: typeof pull.labels = [];
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql")
            return detailsAnswer(
              [{ id: "thread", isResolved: true }],
              [{ number: 3, repository: { nameWithOwner: repository } }],
            );
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = labels;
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
  // An inactive pull request with no thread inventory held reads its details once.
  const first = await reader.read(context, { ...input, active: false });
  expect(first).toMatchObject({ ok: true });
  if (!first.ok) return;
  const firstFacts = first.value.writes[0]?.facts ?? [];
  expect(firstFacts).toContainEqual({
    fact: "closing",
    value: { refs: [{ number: 3, repository }], complete: true },
    version: now,
  });
  expect(firstFacts.some((fact) => fact.fact === "threadInventory")).toBe(true);
  expect(firstFacts.some((fact) => fact.fact === "reviewComments")).toBe(false);
  expect(calls.filter((request) => request.path === "/graphql")).toHaveLength(
    1,
  );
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
  expect(
    written?.facts.find((fact) => fact.fact === "reviewComments")?.value,
  ).toBeString();
  if (marker === undefined) return;
  const held: HeldTarget = {
    ...input,
    open: true,
    departed: false,
    confirmedAt: now,
    copiedAt: now,
    facts: { threadInventory: { ...marker, confirmedAt: now, copiedAt: now } },
  };
  // Held with its inventory and unchanged, an inactive one makes conditional reads alone.
  calls.length = 0;
  const inactive = await reader.read(context, {
    ...input,
    active: false,
    held,
  });
  expect(inactive).toMatchObject({ ok: true, value: { notModified: true } });
  expect(
    calls.every((request) => request.method === "GET" && request.conditional),
  ).toBe(true);
  calls.length = 0;
  labels = pull.labels;
  const newlyActive = await reader.read(context, {
    ...input,
    active: false,
    held,
  });
  expect(
    newlyActive.ok &&
      newlyActive.value.writes[0]?.facts.some(
        (fact) => fact.fact === "reviewComments",
      ),
  ).toBe(true);
  expect(
    calls.some((request) => request.path.includes("/pulls/7/comments?")),
  ).toBe(true);
  calls.length = 0;
  await reader.read(context, { ...input, active: true, held });
  expect(calls.filter((request) => request.path === "/graphql")).toHaveLength(
    1,
  );
  reviewState = "CHANGES_REQUESTED";
  await reader.read(context, { ...input, active: true, held });
  expect(calls.filter((request) => request.path === "/graphql")).toHaveLength(
    2,
  );
});

test("a trusted running ledger triggers active details even when its conversation is too large to keep", async () => {
  const calls: OutboundRequest[] = [];
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql") return detailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = { ...pull, labels: [] };
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/issues/7/comments?")) {
            body = Array.from({ length: 500 }, (_, id) => ({
              id: id + 1,
              body:
                id === 0
                  ? '<!-- drive-pr-ledger -->\n<!-- drive-pr-ledger-data\n{"driver":{"state":"running"}}\n-->'
                  : "A conversation comment.",
              updated_at: at,
              author_association: "MEMBER",
            }));
          }
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const answer = await reader.read(context, {
    kind: "pull",
    target: "pull:7",
    partition,
    active: false,
  });
  expect(answer).toMatchObject({
    ok: true,
    value: {
      writes: [
        {
          facts: expect.arrayContaining([
            expect.objectContaining({
              fact: "driveLedgerMayBeActive",
              value: true,
            }),
            expect.objectContaining({ fact: "commentsHeld", value: false }),
            expect.objectContaining({ fact: "reviewComments" }),
          ]),
        },
      ],
    },
  });
  expect(
    calls.some((request) => request.path.includes("/pulls/7/comments?")),
  ).toBe(true);
});

test("the process reader classifies running, idle and malformed ledgers", async () => {
  const ledger = (state: "running" | "stopped") => {
    const rendered = renderLedger(
      ledgerFromState(freshState(7), {
        generation: 1,
        driver: {
          actor: "drive-bot",
          clone: "clone",
          heartbeat: at,
          state,
        },
        narrative: [],
        claims: [],
      }),
    );
    if ("error" in rendered) throw new Error(rendered.error);
    return rendered.body;
  };
  const runningLedger = ledger("running");
  const by = (login: string, association: string) => ({
    id: 1,
    body: runningLedger,
    updated_at: at,
    author_association: association,
    user: { login },
  });
  let comments: unknown[] = [by("drive-bot[bot]", "NONE")];
  const reader = processWorldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (request.path === "/graphql") return detailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = { ...pull, labels: [] };
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/issues/7/comments?")) body = comments;
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const activity = async () => {
    const answer = await reader.read(context, {
      kind: "pull",
      target: "pull:7",
      partition,
      active: false,
    });
    expect(answer).toMatchObject({ ok: true });
    if (!answer.ok) return null;
    return answer.value.writes[0]?.facts.find(
      (fact) => fact.fact === "driveLedgerMayBeActive",
    )?.value;
  };
  // A bot's association is `NONE` for every reader, and a host may drive under
  // a bot login; the host still identifies its canonical ledger as its own.
  expect(await activity()).toBe(true);
  comments = [
    {
      ...by("drive-bot[bot]", "NONE"),
      body: ledger("stopped"),
    },
  ];
  expect(await activity()).toBe(false);
  comments = [by("private-member", "CONTRIBUTOR")];
  expect(await activity()).toBe(true);
  comments = [
    {
      ...by("private-member", "CONTRIBUTOR"),
      body: runningLedger.replace('"ledgerVersion":2', '"ledgerVersion":9'),
    },
  ];
  expect(await activity()).toBe(true);
  comments = [
    {
      ...by("private-member", "CONTRIBUTOR"),
      body: "<!-- drive-pr-ledger -->",
    },
  ];
  expect(await activity()).toBe(true);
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
                    id: linearId.toUpperCase(),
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
          target: `linear:${linearId}`,
          placement: { scope: "ENG", departed: false, version: now },
          facts: [
            {
              fact: "issue",
              value: { id: linearId, stateId: "todo" },
              version: now,
            },
          ],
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

test("a malformed pull resource row refuses the read without replacing its held family", async () => {
  const fixtures = new Map<string, unknown>();
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (request.path === "/graphql") return detailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = pull.labels;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          for (const [resource, response] of fixtures)
            if (request.path.includes(resource)) body = response;
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const input = {
    partition,
    target: "pull:7",
    kind: "pull",
    active: false,
  } as const;
  const malformed = {
    "/check-runs?": {
      check_runs: [
        { id: 8, head_sha: head, status: "completed", completed_at: at },
      ],
    },
    "/statuses?": [
      {
        context: "build",
        state: "success",
        updated_at: "malformed",
        created_at: at,
      },
    ],
    "/reviews?": [{ id: 8, state: "APPROVED", submitted_at: null }],
  };
  for (const [resource, response] of Object.entries(malformed)) {
    fixtures.set(resource, response);
    expect(await reader.read(context, input)).toMatchObject({
      ok: false,
      failure: { code: "invalid" },
    });
    fixtures.delete(resource);
  }
  fixtures.set("/check-runs?", {
    check_runs: [
      {
        id: 8,
        name: "build",
        head_sha: head,
        status: "queued",
        started_at: null,
        completed_at: null,
        conclusion: null,
      },
    ],
  });
  fixtures.set("/reviews?", [{ id: 9, state: "PENDING", submitted_at: null }]);
  const answer = await reader.read(context, input);
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) return;
  expect(answer.value.writes[0]?.facts).toContainEqual({
    fact: "check:8",
    value: {
      name: "build",
      status: "queued",
      head,
      conclusion: null,
      url: null,
      suite: null,
    },
    version: now,
  });
  expect(
    answer.value.writes[0]?.facts.some((fact) => fact.fact === "review:9"),
  ).toBe(false);
});

test("only the requested Linear UUID or an explicit absence can update the world copy", async () => {
  const calls: OutboundRequest[] = [];
  let answer: OutboundOutcome<OutboundAnswer> = {
    ok: false,
    failure: outboundFailure("not-found", "Linear endpoint was not found"),
  };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          return answer;
        },
      },
    },
    ["ENG"],
  );
  const input = {
    partition: "directory",
    kind: "linear",
    active: false,
    target: `linear:${linearId}`,
  } as const;
  expect(
    await reader.read(context, { ...input, target: "linear:ENG-17" }),
  ).toMatchObject({
    ok: false,
    failure: { code: "invalid" },
  });
  expect(calls).toHaveLength(0);
  expect(await reader.read(context, input)).toMatchObject({
    ok: false,
    failure: { code: "not-found" },
  });
  const successful = (issue: unknown) =>
    ok({ body: { issue }, status: 200, notModified: false });
  answer = successful({
    id: "01234567-89ab-cdef-0123-456789abcdee",
    updatedAt: at,
    team: { key: "ENG" },
  });
  expect(await reader.read(context, input)).toMatchObject({
    ok: false,
    failure: { code: "invalid" },
  });
  answer = successful({
    id: linearId.toUpperCase(),
    updatedAt: at,
    team: { key: "ENG" },
  });
  expect(await reader.read(context, input)).toMatchObject({
    ok: true,
    value: {
      writes: [{ target: input.target, facts: [{ value: { id: linearId } }] }],
    },
  });
  answer = ok({ body: {}, status: 200, notModified: false });
  expect(await reader.read(context, input)).toMatchObject({
    ok: false,
    failure: { code: "invalid" },
  });
  answer = successful(null);
  expect(await reader.read(context, input)).toMatchObject({
    ok: true,
    value: {
      writes: [{ target: input.target, placement: { departed: true } }],
    },
  });
});

test("a repository read keeps its name, default branch, open issues and recent merges", async () => {
  const issue = {
    number: 12,
    title: "Queue item",
    state: "open",
    body: "Do the work",
    created_at: at,
    updated_at: at,
    labels: [{ name: "ready" }],
    assignees: [{ login: "someone" }],
  };
  const merged = {
    ...pull,
    number: 5,
    state: "closed",
    merged_at: at,
    created_at: at,
    base: { ref: "main", sha: "b".repeat(40) },
  };
  const unmerged = { ...pull, number: 6, state: "closed", merged_at: null };
  // Merged before the closed-work retention: trimming would delete its
  // target again, so a sweep neither writes nor lists it.
  const longAgo = isoFromMs(now - 8 * 24 * 60 * 60 * 1000);
  const oldMerge = { ...merged, number: 4, merged_at: longAgo };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) =>
          repositoryAnswer(request.path, {
            open: [pull],
            closed: [merged, unmerged, oldMerge],
            // The issue listing names pull requests too; they are left out.
            issues: [issue, { ...pull, pull_request: {} }],
          }) ?? ok({ body: [], status: 200, notModified: false }),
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
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  const byTarget = new Map(
    answer.value.writes.map((write) => [write.target, write]),
  );
  const facts = Object.fromEntries(
    (byTarget.get("repo")?.facts ?? []).map((fact) => [fact.fact, fact.value]),
  );
  expect(facts).toMatchObject({
    openPulls: [7],
    openIssues: [12],
    recentMerges: [5],
    // Every merge since the closed-work retention's start is listed.
    mergesSince: now - 7 * 24 * 60 * 60 * 1000,
    recentMergeTimes: { "5": now },
    defaultBranch: "main",
    slug: "owner/project",
  });
  // The hub's App reads no file contents: the configuration is not kept.
  expect(facts).not.toHaveProperty("config");
  expect(byTarget.get("issue:12")).toMatchObject({
    kind: "issue",
    open: { value: true, version: now },
  });
  expect(byTarget.get("issue:12")?.facts).toContainEqual({
    fact: "assignees",
    value: ["someone"],
    version: now,
  });
  expect(byTarget.get("pull:5")).toMatchObject({
    open: { value: false },
    markOnHeadChange: "discovered",
  });
  expect(byTarget.get("pull:5")?.facts).toContainEqual({
    fact: "baseHead",
    value: "b".repeat(40),
    version: now,
  });
  expect(byTarget.has("pull:6")).toBe(false);
  expect(byTarget.has("pull:4")).toBe(false);
});

test("a repository read stops closed-pull pagination at the retention boundary", async () => {
  const calls: OutboundRequest[] = [];
  const oldPull = {
    ...pull,
    number: 9,
    state: "closed",
    merged_at: isoFromMs(now - 8 * 24 * 60 * 60 * 1000),
    updated_at: isoFromMs(now - 8 * 24 * 60 * 60 * 1000),
  };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path.includes("/pulls?state=closed"))
            return ok({
              body: [oldPull],
              status: 200,
              notModified: false,
              next: "/repos/owner/project/pulls?state=closed&page=2",
            });
          return (
            repositoryAnswer(request.path, { open: [pull], issues: [] }) ??
            ok({ body: [], status: 200, notModified: false })
          );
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
  expect(answer).toMatchObject({ ok: true });
  expect(
    calls.filter((request) => request.path.includes("/pulls?state=closed")),
  ).toHaveLength(1);
  if (!answer.ok) return;
  const facts = Object.fromEntries(
    (answer.value.writes[0]?.facts ?? []).map((fact) => [
      fact.fact,
      fact.value,
    ]),
  );
  expect(facts.recentMerges).toEqual([]);
});

test("a pull request read keeps its conversation's comments", async () => {
  const comment = {
    id: 99,
    body: "<!-- ledger -->",
    user: { login: "bot" },
    author_association: "MEMBER",
    created_at: at,
    updated_at: at,
  };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (request.path === "/graphql") return detailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = pull.labels;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/issues/7/comments?")) body = [comment];
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const answer = await reader.read(context, {
    partition,
    target: "pull:7",
    kind: "pull",
    active: false,
  });
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  const [write] = answer.value.writes;
  expect(write?.replaces).toContain("comment:");
  expect(write?.facts).toContainEqual({
    fact: "comment:99",
    value: {
      author: "bot",
      association: "MEMBER",
      body: "<!-- ledger -->",
      createdAt: at,
      updatedAt: at,
      url: null,
    },
    version: now,
  });
});

test("a pull request with more comments than the copy holds keeps none of them, and says so", async () => {
  const comments = Array.from({ length: 500 }, (_, index) => ({
    id: index + 1,
    body: "noise",
    user: { login: "bot" },
    created_at: at,
    updated_at: at,
  }));
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (request.path === "/graphql") return detailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = pull.labels;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/issues/7/comments?")) body = comments;
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const answer = await reader.read(context, {
    partition,
    target: "pull:7",
    kind: "pull",
    active: false,
  });
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  const [write] = answer.value.writes;
  expect(write?.replaces).toContain("comment:");
  expect(
    write?.facts.filter((fact) => fact.fact.startsWith("comment:")),
  ).toEqual([]);
  expect(write?.facts).toContainEqual({
    fact: "commentsHeld",
    value: false,
    version: now,
  });
});

test("an issue read answered with another repository's issue finds it gone", async () => {
  const moved = {
    number: 3,
    title: "Moved",
    state: "open",
    body: "Elsewhere now",
    created_at: at,
    updated_at: at,
    labels: [],
    assignees: [],
    repository_url: "https://api.github.com/repos/other/place",
  };
  let body: unknown = moved;
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) =>
          request.path === `/repos/${repository}`
            ? ok({
                body: { full_name: repository, default_branch: "main" },
                status: 200,
                notModified: false,
              })
            : ok({ body, status: 200, notModified: false }),
      },
    },
    [],
  );
  const input = {
    partition,
    target: "issue:12",
    kind: "issue" as const,
    active: false,
  };
  const gone = {
    ok: true,
    value: {
      writes: [
        { target: "issue:12", facts: [], open: { value: false, version: now } },
      ],
    },
  };
  expect(await reader.read(context, input)).toMatchObject(gone);
  // The same number in another repository is another issue too.
  body = { ...moved, number: 12 };
  expect(await reader.read(context, input)).toMatchObject(gone);
  body = {
    ...moved,
    number: 12,
    repository_url: `https://api.github.com/repos/${repository}`,
  };
  expect(await reader.read(context, input)).toMatchObject({
    ok: true,
    value: { writes: [{ target: "issue:12", open: { value: true } }] },
  });
});

test("a repository read whose closed or issue listing fails keeps its open pull requests and holds the listing as null", async () => {
  let failing: { path: string; code: "server-fault" | "rate-limited" } = {
    path: "/pulls?state=closed",
    code: "server-fault",
  };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) =>
          request.path.includes(failing.path)
            ? { ok: false, failure: outboundFailure(failing.code, "down") }
            : (repositoryAnswer(request.path, { open: [pull] }) ??
              ok({ body: [], status: 200, notModified: false })),
      },
    },
    [],
  );
  const input = {
    kind: "repo" as const,
    target: "repo",
    active: false,
    partition,
  };
  const facts = async () => {
    const answer = await reader.read(context, input);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return {};
    expect(answer.value.writes.map((write) => write.target)).toContain(
      "pull:7",
    );
    return Object.fromEntries(
      (answer.value.writes[0]?.facts ?? []).map((fact) => [
        fact.fact,
        fact.value,
      ]),
    );
  };
  expect(await facts()).toMatchObject({
    openPulls: [7],
    openIssues: [],
    recentMerges: null,
    mergesSince: null,
    recentMergeTimes: null,
    mergesCapped: null,
  });
  failing = { path: "/issues?state=open", code: "server-fault" };
  expect(await facts()).toMatchObject({
    openPulls: [7],
    openIssues: null,
    recentMerges: [],
  });
  // A rate limit still fails the read, which waits before it asks again.
  failing = { path: "/issues?state=open", code: "rate-limited" };
  expect(await reader.read(context, input)).toMatchObject({
    ok: false,
    failure: { code: "rate-limited" },
  });
});

/**
 * A reader over a repository whose closed pull requests, all merged inside
 * the retention and updated one a minute apart, fill `pages` pages of 100.
 * `asked` counts the closed listing's pages it was asked for.
 */
function busyRepository(pages: number) {
  const asked = { pages: 0 };
  const updatedAt = (index: number) => now - (index + 1) * 60_000;
  const closed = (page: number) =>
    Array.from({ length: 100 }, (_, at) => {
      const index = page * 100 + at;
      const time = isoFromMs(updatedAt(index));
      return {
        ...pull,
        number: 10_000 - index,
        state: "closed",
        merged_at: time,
        updated_at: time,
        created_at: time,
        base: { ref: "main", sha: "b".repeat(40) },
      };
    });
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (!request.path.includes("/pulls?state=closed"))
            return (
              repositoryAnswer(request.path, { open: [pull], issues: [] }) ??
              ok({ body: [], status: 200, notModified: false })
            );
          const page = Number(/[?&]page=(\d+)/u.exec(request.path)?.[1] ?? 0);
          asked.pages++;
          return ok({
            body: closed(page),
            status: 200,
            notModified: false,
            ...(page + 1 < pages
              ? {
                  next: `/repos/owner/project/pulls?state=closed&page=${page + 1}`,
                }
              : {}),
          });
        },
      },
    },
    [],
  );
  const read = async () => {
    const answer = await reader.read(context, {
      kind: "repo",
      target: "repo",
      active: false,
      partition,
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return {};
    return Object.fromEntries(
      (answer.value.writes[0]?.facts ?? []).map((fact) => [
        fact.fact,
        fact.value,
      ]),
    );
  };
  return { read, asked, updatedAt };
}

test("a repository read lists the merges of more than 300 closed pull requests updated inside the retention", async () => {
  const { read, asked } = busyRepository(4);
  const facts = await read();
  expect(asked.pages).toBe(4);
  expect((facts.recentMerges as number[] | null)?.length).toBe(400);
  expect(Object.keys(facts.recentMergeTimes ?? {})).toHaveLength(400);
  expect(facts).toMatchObject({
    mergesSince: now - 7 * 24 * 60 * 60 * 1000,
    mergesCapped: false,
  });
});

test("a repository read past the merge listing's page cap holds the merges it read, covered from just after the last one", async () => {
  const { read, asked, updatedAt } = busyRepository(MERGE_PAGES + 2);
  const facts = await read();
  const listed = MERGE_PAGES * 100;
  expect(asked.pages).toBe(MERGE_PAGES);
  expect((facts.recentMerges as number[] | null)?.length).toBe(listed);
  expect(Object.keys(facts.recentMergeTimes ?? {})).toHaveLength(listed);
  expect(facts).toMatchObject({
    mergesSince: updatedAt(listed - 1) + 1,
    mergesCapped: true,
  });
});
