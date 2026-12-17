/**
 * Production `plugin/hub/process/world-reader.ts`: an open pull request whose
 * drive ledger stopped `HITL_PARKED` on a review thread is not polled as an
 * active drive (`DRIVE_ACTIVITY` false), yet keeps `reviewCommentsHeld: true`,
 * its `reviewComment:<id>` facts, and each thread's `rootCommentId`, so a
 * later `pull_request_review_comment` reply applies directly without losing
 * the copy. Non-thread parks and converged drives keep `reviewCommentsHeld`
 * false and do not fetch `/pulls/{n}/comments`.
 */
import { afterEach, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import {
  ledgerFromState,
  renderLedger,
  type Ledger,
} from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { freshState } from "../../../skills/drive-pr/scripts/lib/state/schema.ts";
import { DRIVE_EXIT } from "../../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { applyHandler } from "../../core/apply-deliveries.ts";
import type { OutboundRequest } from "../../core/outbound.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import { runUnit, type UnitContext } from "../../core/unit.ts";
import { APPLY_JOB } from "../../core/webhooks.ts";
import {
  DRIVE_ACTIVITY,
  readWorldTargets,
  takeDueRead,
  writeWorld,
} from "../../core/world-operations.ts";
import {
  type IntakeHarness,
  intakeHarness,
} from "../../core/__tests__/webhook-harness.ts";
import { worldReader } from "../world-reader.ts";

const now = 1_800_000_000_000;
const at = isoFromMs(now);
const head = "a".repeat(40);
const REPO = repositoryPartition("acme/widgets");
const context: UnitContext = {
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
};

let harness: IntakeHarness | null = null;
afterEach(() => {
  harness?.close();
  harness = null;
});

function stoppedLedgerBody(exit: number, parked: Ledger["parked"]): string {
  const ledger: Ledger = {
    ...ledgerFromState(freshState(7), {
      generation: 1,
      driver: {
        actor: "wt-0123456789abcdef",
        clone: "clone-a@host",
        heartbeat: at,
        state: "stopped",
        exit,
      },
      narrative: [],
      claims: [],
    }),
    round: 1,
    parked,
  };
  const rendered = renderLedger(ledger);
  if ("error" in rendered) throw new Error(rendered.error);
  return rendered.body;
}

function pullOutbound(
  issueComments: unknown[],
  reviewComments: unknown[],
  calls: string[],
) {
  return async (_context: UnitContext, request: OutboundRequest) => {
    calls.push(request.path);
    if (request.path === "/repos/acme/widgets/pulls/7")
      return ok({
        status: 200,
        body: {
          number: 7,
          state: "open",
          draft: false,
          merged: false,
          title: "Parked work",
          body: "",
          html_url: "https://github.com/acme/widgets/pull/7",
          created_at: at,
          updated_at: at,
          user: { login: "alice" },
          labels: [],
          head: { sha: head, ref: "feat" },
          base: { sha: "b".repeat(40), ref: "main" },
        },
        headers: {},
        notModified: false,
      });
    if (request.path === "/repos/acme/widgets/issues/7/comments?per_page=100")
      return ok({
        status: 200,
        body: issueComments,
        headers: {},
        notModified: false,
      });
    if (request.path === "/repos/acme/widgets/pulls/7/comments?per_page=100")
      return ok({
        status: 200,
        body: reviewComments,
        headers: {},
        notModified: false,
      });
    if (request.path === "/graphql")
      return ok({
        status: 200,
        body: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "PRRT_park1",
                    isResolved: false,
                    comments: { nodes: [{ databaseId: 101 }] },
                  },
                ],
              },
              closingIssuesReferences: {
                pageInfo: { hasNextPage: false },
                nodes: [],
              },
            },
          },
        },
        headers: {},
        notModified: false,
      });
    return ok({
      status: 200,
      body: request.path.includes("/check-runs") ? { check_runs: [] } : [],
      headers: {},
      notModified: false,
    });
  };
}

test("production worldReader keeps review comments and rootCommentId for a thread-parked PR without marking it active", async () => {
  const calls: string[] = [];
  const ledgerBody = stoppedLedgerBody(DRIVE_EXIT.HITL_PARKED, [
    {
      key: "PRRT_park1",
      kind: "thread",
      reason: "needs decision",
      round: 1,
      at,
    },
  ]);
  const issueComments = [
    {
      id: 701,
      body: ledgerBody,
      user: { login: "drive-bot" },
      author_association: "MEMBER",
      created_at: at,
      updated_at: at,
      html_url: "https://github.com/acme/widgets/pull/7#issuecomment-701",
    },
  ];
  const reviewComments = [
    {
      id: 101,
      body: "Please choose A or B",
      user: { login: "reviewer[bot]" },
      author_association: "NONE",
      created_at: at,
      updated_at: at,
      html_url: "https://github.com/acme/widgets/pull/7#discussion_r101",
    },
  ];
  const h = intakeHarness([]);
  const nowAt = h.ports.clock.now();
  h.ports.outbound.call = pullOutbound(issueComments, reviewComments, calls);
  harness = h;
  const reader = worldReader(h.ports, []);
  const read = await reader.read(
    { ...context, deadlineAt: nowAt + 30_000 },
    {
      partition: REPO,
      target: "pull:7",
      kind: "pull",
      active: false,
      held: null,
    },
  );
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  const pull = read.value.writes[0];
  expect(pull).toBeDefined();
  const byFact = new Map(pull?.facts.map((f) => [f.fact, f.value]));
  expect(byFact.get(DRIVE_ACTIVITY)).toBe(false);
  expect(byFact.get("reviewCommentsHeld")).toBe(true);
  expect(byFact.get("reviewComment:101")).toMatchObject({
    author: "reviewer[bot]",
    body: "Please choose A or B",
  });
  expect(byFact.get("thread:PRRT_park1")).toEqual({
    resolved: false,
    rootCommentId: 101,
  });
  expect(calls).toContain("/repos/acme/widgets/pulls/7/comments?per_page=100");

  // Store the read and deliver a human reply webhook: it applies directly with
  // no mark and keeps reviewCommentsHeld true.
  const stored = await runUnit(
    h.ports,
    { name: "seed", timeoutMs: 5_000 },
    (ctx) =>
      h.ports.storage.run(ctx, REPO, writeWorld, {
        now: nowAt,
        read: { at: nowAt, swept: false },
        applied: [],
        writes: [...read.value.writes],
      }),
  );
  expect(stored.ok).toBe(true);
  h.ports.advance(10_000);
  const replyAt = isoFromMs(h.ports.clock.now());
  await h.github(
    {
      action: "created",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 7 },
      comment: {
        id: 102,
        in_reply_to_id: 101,
        body: "answer: A",
        user: { login: "alice" },
        author_association: "MEMBER",
        created_at: replyAt,
        updated_at: replyAt,
        html_url: "https://github.com/acme/widgets/pull/7#discussion_r102",
      },
    },
    "del-reply",
    { event: "pull_request_review_comment" },
  );
  const handler = applyHandler(h.ports, (_context, after) =>
    ok([DIRECTORY_PARTITION, REPO].filter((name) => name > after)),
  );
  const applied = await runUnit(
    h.ports,
    { name: "apply", timeoutMs: 5_000 },
    (ctx) => handler(ctx, { job: APPLY_JOB, dueAt: h.ports.clock.now() }),
  );
  expect(applied.ok).toBe(true);
  const after = await runUnit(
    h.ports,
    { name: "read", timeoutMs: 5_000 },
    (ctx) =>
      h.ports.storage.run(ctx, REPO, readWorldTargets, {
        targets: ["pull:7"],
      }),
  );
  expect(after.ok).toBe(true);
  if (after.ok) {
    const held = after.value[0];
    expect(held?.facts.reviewCommentsHeld?.value).toBe(true);
    expect(held?.facts["reviewComment:102"]?.value).toMatchObject({
      author: "alice",
      association: "MEMBER",
      body: "answer: A",
      inReplyToId: 101,
    });
  }
  const due = await runUnit(h.ports, { name: "due", timeoutMs: 5_000 }, (ctx) =>
    h.ports.storage.run(ctx, REPO, takeDueRead, { now: h.ports.clock.now() }),
  );
  expect(due.ok).toBe(true);
  if (due.ok) expect(due.value).toBeNull();
});

test("production worldReader skips review comments for a finding-only park or converged PR", async () => {
  for (const [exit, parked] of [
    [
      DRIVE_EXIT.HITL_PARKED,
      [
        {
          key: "finding-1",
          kind: "finding",
          reason: "needs answer",
          round: 1,
          at,
        },
      ],
    ],
    [DRIVE_EXIT.CONVERGED, []],
  ] as const) {
    const calls: string[] = [];
    const issueComments = [
      {
        id: 701,
        body: stoppedLedgerBody(exit, [...parked]),
        user: { login: "drive-bot" },
        author_association: "MEMBER",
        created_at: at,
        updated_at: at,
        html_url: "https://github.com/acme/widgets/pull/7#issuecomment-701",
      },
    ];
    harness?.close();
    const h = intakeHarness([]);
    const nowAt = h.ports.clock.now();
    h.ports.outbound.call = pullOutbound(issueComments, [], calls);
    harness = h;
    const reader = worldReader(h.ports, []);
    const read = await reader.read(
      { ...context, deadlineAt: nowAt + 30_000 },
      {
        partition: REPO,
        target: "pull:7",
        kind: "pull",
        active: false,
        held: null,
      },
    );
    expect(read.ok).toBe(true);
    if (!read.ok) continue;
    const byFact = new Map(
      read.value.writes[0]?.facts.map((f) => [f.fact, f.value]),
    );
    expect(byFact.get(DRIVE_ACTIVITY)).toBe(false);
    expect(byFact.get("reviewCommentsHeld")).toBe(false);
    expect(calls).not.toContain(
      "/repos/acme/widgets/pulls/7/comments?per_page=100",
    );
  }
});
