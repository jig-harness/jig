import { afterEach, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { applyHandler } from "../apply-deliveries.ts";
import type { MetricSample } from "../observability.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "../partitions.ts";
import { runUnit } from "../unit.ts";
import { admitDelivery } from "../webhook-operations.ts";
import { APPLY_JOB } from "../webhooks.ts";
import {
  issueTarget,
  readWorldTargets,
  takeDueRead,
  writeWorld,
} from "../world-operations.ts";
import { worldReader } from "../world-reader.ts";
import { refreshWorld } from "../world-refresh.ts";
import { type IntakeHarness, intakeHarness } from "./webhook-harness.ts";
import { repositoryAnswer } from "./fake-ports.ts";

const REPO = repositoryPartition("acme/widgets");
const HEAD = "a".repeat(40);
const ISSUE = "72da581a-d860-4f71-801e-cb414c81e4fa";
const iso = (at: number) => new Date(at).toISOString();
let harness: IntakeHarness;
afterEach(() => harness.close());

function apply(partitions = [DIRECTORY_PARTITION, REPO]) {
  const { ports } = harness;
  const handler = applyHandler(ports, (_context, after) =>
    ok(partitions.filter((name) => name > after)),
  );
  return runUnit(ports, { name: "test-apply", timeoutMs: 30_000 }, (context) =>
    handler(context, { job: APPLY_JOB, dueAt: ports.clock.now() }),
  );
}

function world(partition: string, targets: readonly string[]) {
  const { ports } = harness;
  return runUnit(ports, { name: "test-read", timeoutMs: 1000 }, (context) =>
    ports.storage.run(context, partition, readWorldTargets, { targets }),
  );
}

function dueRead(target: string, kind: "pull" | "issue") {
  const { ports } = harness;
  return runUnit(ports, { name: "test-due", timeoutMs: 1000 }, (context) =>
    ports.storage.run(context, REPO, takeDueRead, { now: ports.clock.now() }),
  ).then((due) => expect(due).toEqual(ok({ target, kind })));
}

function pull(at: number, draft: boolean) {
  return {
    repository: { full_name: "acme/widgets" },
    pull_request: {
      number: 7,
      updated_at: iso(at),
      title: "Test",
      head: { sha: HEAD },
      draft,
      labels: [{ name: "drive" }],
      state: "open",
    },
  };
}

function issue(at: number, team: string) {
  return {
    type: "Issue",
    action: "update",
    data: {
      id: ISSUE.toUpperCase(),
      updatedAt: iso(at),
      team: { key: team },
      title: `Issue in ${team}`,
    },
  };
}

test("a delivery applies its versioned facts and leaves confirmation unchanged", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const before = ports.clock.now();
  const confirmed = await runUnit(
    ports,
    { name: "test-confirm", timeoutMs: 1000 },
    (context) =>
      ports.storage.run(context, REPO, writeWorld, {
        now: before,
        read: { at: before, swept: false },
        applied: [],
        writes: [
          {
            target: "pull:7",
            kind: "pull",
            facts: [{ fact: "draft", value: false, version: before }],
          },
        ],
      }),
  );
  expect(confirmed.ok).toBe(true);
  ports.advance(1000);
  expect(
    (
      await harness.github(pull(ports.clock.now(), true), "new", {
        event: "pull_request",
      })
    ).status,
  ).toBe(202);
  expect(
    (
      await harness.github(pull(before, false), "old", {
        event: "pull_request",
      })
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  expect(await world(REPO, ["pull:7"])).toEqual(
    ok([
      expect.objectContaining({
        confirmedAt: before,
        facts: expect.objectContaining({
          draft: expect.objectContaining({ value: true, confirmedAt: before }),
          head: expect.objectContaining({ value: HEAD, confirmedAt: null }),
        }),
      }),
    ]),
  );
  expect(harness.rows("webhook_bodies").map((row) => row.applied_at)).toEqual([
    ports.clock.now(),
    ports.clock.now(),
  ]);
});

test("applying GitHub deliveries refreshes the pending body total", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const first = pull(at, true);
  const second = pull(at + 1, false);
  expect(
    (await harness.github(first, "a", { event: "pull_request" })).status,
  ).toBe(202);
  ports.advance(1);
  expect(
    (await harness.github(second, "b", { event: "pull_request" })).status,
  ).toBe(202);
  const samples: MetricSample[] = [];
  const emit = ports.observability.metric;
  ports.observability.metric = (context, sample) => {
    samples.push(sample);
    return emit(context, sample);
  };
  expect(await apply()).toEqual(ok(undefined));
  const held = samples.filter(
    (sample) => sample.name === "hub_webhook_held_body_bytes",
  );
  expect(held.map((sample) => sample.value)).toEqual([
    new TextEncoder().encode(JSON.stringify(second)).byteLength,
    0,
  ]);
  expect(held.map((sample) => sample.labels)).toEqual([
    { source: "github", partition: REPO },
    { source: "github", partition: REPO },
  ]);
});

test("a check and status addressed by head apply without marking the pull", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const { repository } = pull(at, true);
  expect(
    (await harness.github(pull(at, true), "pull", { event: "pull_request" }))
      .status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  expect(
    (
      await harness.github(
        {
          repository,
          action: "completed",
          check_run: {
            id: 8,
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            completed_at: iso(at),
          },
        },
        "check",
        { event: "check_run" },
      )
    ).status,
  ).toBe(202);
  expect(
    (
      await harness.github(
        {
          repository,
          sha: HEAD,
          context: "ci",
          state: "success",
          updated_at: iso(at),
        },
        "status",
        { event: "status" },
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  expect(await world(REPO, ["pull:7"])).toEqual(
    ok([
      expect.objectContaining({
        facts: expect.objectContaining({
          "check:8": expect.objectContaining({
            value: expect.objectContaining({
              conclusion: "success",
              head: HEAD,
            }),
          }),
          "status:ci": expect.objectContaining({
            value: {
              state: "success",
              head: HEAD,
              url: null,
              description: null,
            },
          }),
        }),
      }),
    ]),
  );
  expect(
    harness.rows("world_targets").every((row) => row.read_due_at === null),
  ).toBe(true);
});

test("id-only check deliveries mark the same pull once after the first mark", async () => {
  harness = intakeHarness([], undefined, 0);
  const { ports } = harness;
  const check = (id: number) => ({
    repository: { full_name: "acme/widgets" },
    check_suite: { id, head_sha: HEAD, pull_requests: [{ number: 7 }] },
  });
  const due = () =>
    runUnit(ports, { name: "test-due", timeoutMs: 1000 }, (context) =>
      ports.storage.run(context, REPO, takeDueRead, { now: ports.clock.now() }),
    );
  expect(
    (await harness.github(check(1), "d1", { event: "check_suite" })).body
      .outcome,
  ).toBe("admitted-reread");
  expect(await apply()).toEqual(ok(undefined));
  ports.advance(9000);
  expect(
    (await harness.github(check(2), "d2", { event: "check_suite" })).body
      .outcome,
  ).toBe("admitted-reread");
  expect(await apply()).toEqual(ok(undefined));
  expect(await due()).toEqual(ok(null));
  ports.advance(1000);
  expect(await due()).toEqual(ok({ target: "pull:7", kind: "pull" }));
  expect(await due()).toEqual(ok(null));
});

test("a stale in-queue Linear delivery cannot retain content or return a departed issue", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const before = ports.clock.now();
  expect((await harness.linear(issue(before, "ENG"), "initial")).status).toBe(
    202,
  );
  expect(await apply()).toEqual(ok(undefined));
  expect(await world(DIRECTORY_PARTITION, [issueTarget(ISSUE)])).toEqual(
    ok([expect.objectContaining({ departed: false })]),
  );
  ports.advance(2000);
  expect(
    (await harness.linear(issue(ports.clock.now(), "OUT"), "departure")).body
      .outcome,
  ).toBe("departure");
  expect(
    (await harness.linear(issue(before + 1000, "ENG"), "stale")).body.outcome,
  ).toBe("filtered");
  expect(await apply()).toEqual(ok(undefined));
  expect(await world(DIRECTORY_PARTITION, [issueTarget(ISSUE)])).toEqual(
    ok([expect.objectContaining({ departed: true, facts: {} })]),
  );
  expect(harness.rows("webhook_bodies").every((row) => row.body === null)).toBe(
    true,
  );
  expect(
    harness.rows("webhook_bodies").every((row) => row.applied_at !== null),
  ).toBe(true);
});

test("a check received before its pull is discovered schedules the detailed read", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const { repository, pull_request: header } = pull(at, true);
  expect(
    (
      await harness.github(
        {
          repository,
          check_run: {
            id: 8,
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            completed_at: iso(at),
          },
        },
        "early-check",
        { event: "check_run" },
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  const reader = worldReader(
    {
      clock: ports.clock,
      outbound: {
        call: async (_context, request) =>
          repositoryAnswer(request.path, { open: [header] }) ??
          ok({ status: 200, body: [header], notModified: false }),
      },
    },
    [],
  );
  const due = () =>
    runUnit(ports, { name: "test-due", timeoutMs: 1000 }, (context) =>
      ports.storage.run(context, REPO, takeDueRead, { now: ports.clock.now() }),
    );
  ports.advance(10_000);
  expect(await due()).toEqual(ok({ target: "repo", kind: "repo" }));
  expect(
    await runUnit(ports, { name: "test-repo", timeoutMs: 1000 }, (context) =>
      refreshWorld(ports, reader, context, REPO, "repo", "repo", false),
    ),
  ).toEqual(ok(true));
  ports.advance(10_000);
  expect(await due()).toEqual(ok({ target: "pull:7", kind: "pull" }));
});

test("repositories from new and legacy webhooks share the same lowercase world view", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const legacy = "repo:Acme/Widgets";
  const old = {
    ...pull(at, false),
    repository: { full_name: "Acme/Widgets" },
  };
  expect(
    await runUnit(
      ports,
      { name: "test-old-admission", timeoutMs: 1000 },
      (context) =>
        ports.storage.run(context, legacy, admitDelivery, {
          source: "github",
          deliveryId: "old",
          event: "pull_request",
          receivedAt: at,
          bodyHash: "old-body",
          body: JSON.stringify(old),
          bodyBudget: 10_000,
        }),
    ),
  ).toEqual(
    ok({
      admission: "admitted",
      reread: false,
      heldBodyBytes: new TextEncoder().encode(JSON.stringify(old)).byteLength,
    }),
  );
  expect(await apply([legacy])).toEqual(ok(undefined));
  expect(await world(REPO, ["pull:7"])).toEqual(
    ok([
      expect.objectContaining({
        facts: expect.objectContaining({
          draft: expect.objectContaining({ value: false }),
        }),
      }),
    ]),
  );
  expect(harness.rows("webhook_bodies")[0]?.applied_at).toBe(at);
  ports.advance(1000);
  expect(
    (
      await harness.github(
        {
          ...pull(ports.clock.now(), true),
          repository: { full_name: "Acme/Widgets" },
        },
        "new",
        { event: "pull_request" },
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  expect(await world(REPO, ["pull:7"])).toEqual(
    ok([
      expect.objectContaining({
        facts: expect.objectContaining({
          draft: expect.objectContaining({ value: true }),
        }),
      }),
    ]),
  );
  expect(await world(legacy, ["pull:7"])).toEqual(ok([]));
});

test("checks for a head GitHub has not announced trigger a read again after synchronization", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const { repository, pull_request: initial } = pull(at, true);
  const event = { event: "pull_request" };
  const submit = (body: unknown, id: string, type = event) =>
    harness.github(body, id, type);
  expect(
    (await submit({ repository, pull_request: initial }, "initial")).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  const next = "b".repeat(40);
  expect(
    (
      await submit(
        {
          repository,
          check_run: {
            id: 8,
            head_sha: next,
            status: "completed",
            conclusion: "success",
            completed_at: iso(at),
            pull_requests: [{ number: 7 }],
          },
        },
        "early",
        { event: "check_run" },
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  ports.advance(10_000);
  await dueRead("pull:7", "pull");
  expect(
    (
      await submit(
        {
          repository,
          action: "synchronize",
          pull_request: {
            ...initial,
            head: { sha: next },
            updated_at: iso(ports.clock.now()),
          },
        },
        "sync",
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  ports.advance(10_000);
  await dueRead("pull:7", "pull");
});

test("an associated check cannot supply facts for an undiscovered head", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const { repository, pull_request: initial } = pull(at, true);
  expect(
    (
      await harness.github(
        {
          repository,
          check_run: {
            id: 8,
            head_sha: HEAD,
            status: "completed",
            conclusion: "failure",
            completed_at: iso(at),
            pull_requests: [{ number: 7 }],
          },
        },
        "cold-check",
        { event: "check_run" },
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  ports.advance(10_000);
  await dueRead("pull:7", "pull");
  const next = "c".repeat(40);
  expect(
    (
      await harness.github(
        {
          repository,
          action: "synchronize",
          pull_request: {
            ...initial,
            head: { sha: next },
            updated_at: iso(ports.clock.now()),
          },
        },
        "sync",
        { event: "pull_request" },
      )
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  const copied = await world(REPO, ["pull:7"]);
  expect(copied.ok && copied.value[0]?.facts["check:8"]).toBeUndefined();
  ports.advance(10_000);
  await dueRead("pull:7", "pull");
});

test("a body a departure cleared before it was applied applies as nothing and is then let go", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const before = ports.clock.now();
  expect((await harness.linear(issue(before, "ENG"), "initial")).status).toBe(
    202,
  );
  ports.advance(2000);
  expect(
    (await harness.linear(issue(ports.clock.now(), "OUT"), "departure")).body
      .outcome,
  ).toBe("departure");
  // The first delivery's body was cleared, and is still to apply.
  expect(
    harness
      .rows("webhook_bodies")
      .map((row) => [row.delivery_id, row.body, row.applied_at]),
  ).toEqual([
    [expect.any(String), null, null],
    [expect.any(String), null, null],
  ]);
  expect(await apply()).toEqual(ok(undefined));
  expect(await world(DIRECTORY_PARTITION, [issueTarget(ISSUE)])).toEqual(
    ok([expect.objectContaining({ departed: true, facts: {} })]),
  );
  // Applied, so the trim lets the rows go; and no read is owed.
  expect(
    harness.rows("webhook_bodies").every((row) => row.applied_at !== null),
  ).toBe(true);
  ports.advance(60_000);
  expect(
    await runUnit(ports, { name: "test-due", timeoutMs: 1000 }, (context) =>
      ports.storage.run(context, DIRECTORY_PARTITION, takeDueRead, {
        now: ports.clock.now(),
      }),
    ),
  ).toEqual(ok(null));
});

function comment(at: number, action: string, body: string) {
  return {
    action,
    repository: { full_name: "acme/widgets" },
    issue: { number: 7, pull_request: { url: "https://example.invalid/7" } },
    comment: {
      id: 41,
      body,
      user: { login: "driver" },
      created_at: iso(at),
      updated_at: iso(at),
    },
  };
}

test("a pull request's comment is kept from its delivery, edited in place and cleared when deleted", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const held = async () => {
    const read = await world(REPO, ["pull:7"]);
    return read.ok ? read.value[0]?.facts["comment:41"] : undefined;
  };
  await harness.github(comment(at, "created", "ledger v1"), "c1", {
    event: "issue_comment",
  });
  expect(await apply()).toEqual(ok(undefined));
  expect((await held())?.value).toMatchObject({ body: "ledger v1" });
  const observed = await world(REPO, ["pull:7"]);
  expect(
    observed.ok && observed.value[0]?.facts["driveLedgerActivityObserved"],
  ).toMatchObject({ value: true, version: at + 1 });
  ports.advance(1_000);
  await harness.github(
    comment(ports.clock.now(), "edited", "ledger v2"),
    "c2",
    { event: "issue_comment" },
  );
  expect(await apply()).toEqual(ok(undefined));
  expect((await held())?.value).toMatchObject({ body: "ledger v2" });
  ports.advance(1_000);
  // A deletion carries the comment as it last was; it clears the fact all the same.
  await harness.github(comment(at + 1_000, "deleted", "ledger v2"), "c3", {
    event: "issue_comment",
  });
  expect(await apply()).toEqual(ok(undefined));
  expect((await held())?.value).toBeNull();
});

test("a comment delivery marks an unheld conversation newer without retaining its comment", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const seeded = await runUnit(
    ports,
    { name: "test-seed", timeoutMs: 1000 },
    (context) =>
      ports.storage.run(context, REPO, writeWorld, {
        now: at,
        read: { at, swept: false },
        applied: [],
        writes: [
          {
            target: "pull:7",
            kind: "pull",
            facts: [
              { fact: "commentsHeld", value: false, version: at },
              {
                fact: "driveLedgerActivityObserved",
                value: true,
                version: at + 1_000,
              },
            ],
            replaces: ["comment:"],
          },
        ],
      }),
  );
  expect(seeded.ok).toBe(true);
  ports.advance(1_000);
  await harness.github(
    // GitHub's source timestamp can precede receipt while still describing
    // an observation that arrived after the assessment.
    comment(at, "created", "ledger v1"),
    "c1",
    { event: "issue_comment" },
  );
  expect(await apply()).toEqual(ok(undefined));
  const read = await world(REPO, ["pull:7"]);
  expect(read.ok && read.value[0]?.facts["commentsHeld"]?.value).toBe(false);
  expect(read.ok && read.value[0]?.facts["comment:41"]).toBeUndefined();
  expect(
    read.ok && read.value[0]?.facts["driveLedgerActivityObserved"]?.value,
  ).toBe(true);
  expect(
    read.ok && read.value[0]?.facts["driveLedgerActivityObserved"]?.version,
  ).toBe(ports.clock.now() + 1);
});

test("an unreadable comment delivery refreshes and signals a held conversation", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  await harness.github(
    { ...comment(at, "created", "ledger v1"), comment: { id: 41 } },
    "c1",
    { event: "issue_comment" },
  );
  expect(await apply()).toEqual(ok(undefined));
  const read = await world(REPO, ["pull:7"]);
  expect(read.ok && read.value[0]?.facts["comment:41"]).toBeUndefined();
  expect(
    read.ok && read.value[0]?.facts["driveLedgerActivityObserved"]?.value,
  ).toBe(true);
  expect(
    read.ok && read.value[0]?.facts["driveLedgerActivityObserved"]?.version,
  ).toBe(ports.clock.now() + 1);
  ports.advance(10_000);
  await dueRead("pull:7", "pull");
});

test("an issue that is not a pull request is kept as a GitHub issue, and a deleted one is marked to be read", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const payload = (action: string) => ({
    action,
    repository: { full_name: "acme/widgets" },
    issue: {
      number: 12,
      title: "Queue item",
      state: "open",
      body: "Do it",
      created_at: iso(at),
      updated_at: iso(at),
      labels: [{ name: "ready" }],
      assignees: [{ login: "someone" }],
    },
  });
  await harness.github(payload("opened"), "i1", { event: "issues" });
  expect(await apply()).toEqual(ok(undefined));
  const opened = await world(REPO, ["issue:12"]);
  expect(opened.ok && opened.value[0]).toMatchObject({
    kind: "issue",
    open: true,
  });
  expect(opened.ok && opened.value[0]?.facts.assignees?.value).toEqual([
    "someone",
  ]);
  await harness.github(payload("deleted"), "i2", { event: "issues" });
  expect(await apply()).toEqual(ok(undefined));
  ports.advance(10_000);
  await dueRead("issue:12", "issue");
});

test("a transferred issue is closed by its delivery, without a read", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const payload = (action: string) => ({
    action,
    repository: { full_name: "acme/widgets" },
    issue: {
      number: 12,
      title: "Queue item",
      state: "open",
      body: "Do it",
      created_at: iso(at),
      updated_at: iso(at),
      labels: [],
      assignees: [],
    },
  });
  await harness.github(payload("opened"), "t1", { event: "issues" });
  expect(await apply()).toEqual(ok(undefined));
  ports.advance(1_000);
  await harness.github(payload("transferred"), "t2", { event: "issues" });
  expect(await apply()).toEqual(ok(undefined));
  const moved = await world(REPO, ["issue:12"]);
  expect(moved.ok && moved.value[0]).toMatchObject({
    kind: "issue",
    open: false,
  });
});

test("a pull request opened or closed marks the repository's listings to be read, one edited does not", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const at = ports.clock.now();
  const repoDue = () =>
    harness
      .rows("world_targets")
      .some((row) => row.target === "repo" && row.read_due_at !== null);
  await harness.github({ ...pull(at, false), action: "edited" }, "p1", {
    event: "pull_request",
  });
  expect(await apply()).toEqual(ok(undefined));
  expect(repoDue()).toBe(false);
  for (const [action, id] of [
    ["opened", "p2"],
    ["closed", "p3"],
    ["reopened", "p4"],
  ] as const) {
    harness.close();
    harness = intakeHarness();
    await harness.github(
      { ...pull(harness.ports.clock.now(), false), action },
      id,
      { event: "pull_request" },
    );
    expect(await apply()).toEqual(ok(undefined));
    expect([action, repoDue()]).toEqual([action, true]);
  }
});

test("a pull request delivery whose body is not kept marks the repository's listings to be read", async () => {
  harness = intakeHarness(["ENG"], undefined, 0);
  const { ports } = harness;
  const delivered = await harness.github(
    { ...pull(ports.clock.now(), false), action: "opened" },
    "p1",
    { event: "pull_request" },
  );
  expect(delivered.body.outcome).toBe("admitted-reread");
  expect(await apply()).toEqual(ok(undefined));
  expect(
    harness
      .rows("world_targets")
      .some((row) => row.target === "repo" && row.read_due_at !== null),
  ).toBe(true);
});

test("a pull request delivery keeps its assignees and clears them when unassigned", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const first = pull(ports.clock.now(), false);
  await harness.github(
    {
      ...first,
      action: "assigned",
      pull_request: {
        ...first.pull_request,
        assignees: [{ login: "dana" }, { login: "alex" }],
      },
    },
    "pa1",
    { event: "pull_request" },
  );
  expect(await apply()).toEqual(ok(undefined));
  const assigned = await world(REPO, ["pull:7"]);
  expect(assigned.ok && assigned.value[0]?.facts.assignees?.value).toEqual([
    "alex",
    "dana",
  ]);
  const second = pull(ports.clock.now() + 1_000, false);
  await harness.github(
    {
      ...second,
      action: "unassigned",
      pull_request: { ...second.pull_request, assignees: [] },
    },
    "pa2",
    { event: "pull_request" },
  );
  expect(await apply()).toEqual(ok(undefined));
  const unassigned = await world(REPO, ["pull:7"]);
  expect(unassigned.ok && unassigned.value[0]?.facts.assignees?.value).toEqual(
    [],
  );
});

test("an issue delivery marks its issue to be read, so its queue row follows it", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  expect(
    (await harness.linear(issue(ports.clock.now(), "ENG"), "update")).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  const due = () =>
    runUnit(ports, { name: "test-due", timeoutMs: 1000 }, (context) =>
      ports.storage.run(context, DIRECTORY_PARTITION, takeDueRead, {
        now: ports.clock.now(),
      }),
    );
  expect(await due()).toEqual(ok(null));
  ports.advance(10_000);
  expect(await due()).toEqual(
    ok({ target: issueTarget(ISSUE), kind: "linear" }),
  );
});
