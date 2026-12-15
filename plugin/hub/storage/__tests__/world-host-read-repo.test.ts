/**
 * A host's `read` of a repository target (`core/world-host-read.ts`) when a
 * delivery has marked it for re-reading or brought in an open pull request
 * missing from its `openPulls` listing: the hub never serves the stale
 * listing as current, and either returns a refreshed listing that names the
 * pull request or answers stale with its cause.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import { applyHandler } from "../../core/apply-deliveries.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import { runUnit, type UnitContext } from "../../core/unit.ts";
import { admitDelivery } from "../../core/webhook-operations.ts";
import { APPLY_JOB } from "../../core/webhooks.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import { MARKED_JOB, markedHandler } from "../../core/world-marked.ts";
import { type TargetWrite, writeWorld } from "../../core/world-operations.ts";
import { MOST } from "../world-write.ts";
import { fixture, host, REPO, upstream } from "./world-host-read-fixtures.ts";

const PARTITION = repositoryPartition(REPO);
const REPO_TARGET = { kind: "repo", repository: REPO } as const;
const HEAD = "a".repeat(40);
const MINUTE = 60_000;

async function confirmRepo(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
  openPulls: readonly number[],
  at: number,
) {
  const saved = await ports.storage.run(context, PARTITION, writeWorld, {
    writes: [
      {
        target: "repo",
        kind: "repo",
        facts: [
          { fact: "slug", value: REPO, version: at },
          { fact: "defaultBranch", value: "main", version: at },
          { fact: "openPulls", value: [...openPulls], version: at },
        ],
      },
      ...openPulls.map((number) => ({
        target: `pull:${number}`,
        kind: "pull" as const,
        open: { value: true, version: at },
        facts: [{ fact: "state", value: "open", version: at }],
      })),
    ],
    read: { at, swept: false },
    now: at,
    applied: [],
  });
  expect(saved.ok).toBe(true);
}

/**
 * `confirmRepo` past one write's cap: the listing in one write, the pulls in
 * batches. `listed` is what the listing names, when it differs from the pulls
 * the partition holds.
 */
async function confirmRepoInBatches(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
  openPulls: readonly number[],
  at: number,
  listed: readonly number[] = openPulls,
) {
  const save = (writes: readonly TargetWrite[]) =>
    ports.storage.run(context, PARTITION, writeWorld, {
      writes,
      read: { at, swept: false },
      now: at,
      applied: [],
    });
  const listing: TargetWrite = {
    target: "repo",
    kind: "repo",
    facts: [
      { fact: "slug", value: REPO, version: at },
      { fact: "defaultBranch", value: "main", version: at },
      { fact: "openPulls", value: [...listed], version: at },
    ],
  };
  expect((await save([listing])).ok).toBe(true);
  for (let index = 0; index < openPulls.length; index += MOST) {
    const batch = openPulls.slice(index, index + MOST).map(
      (number): TargetWrite => ({
        target: `pull:${number}`,
        kind: "pull",
        open: { value: true, version: at },
        facts: [{ fact: "state", value: "open", version: at }],
      }),
    );
    expect((await save(batch)).ok).toBe(true);
  }
}

async function applyPullDelivery(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
  deliveryId: string,
  action: "opened" | "labeled" | "closed",
  pullNumber: number,
  labels: readonly string[] = [],
) {
  const at = ports.clock.now();
  const body = JSON.stringify({
    action,
    repository: { full_name: REPO },
    pull_request: {
      number: pullNumber,
      updated_at: isoFromMs(at),
      title: `PR #${pullNumber}`,
      head: { sha: HEAD },
      draft: false,
      labels: labels.map((name) => ({ name })),
      state: action === "closed" ? "closed" : "open",
    },
  });
  const admitted = await ports.storage.run(context, PARTITION, admitDelivery, {
    source: "github",
    deliveryId,
    event: "pull_request",
    body,
    bodyHash: deliveryId,
    receivedAt: at,
    bodyBudget: 1_000_000,
    hint: { pulls: [pullNumber], head: HEAD },
  });
  expect(admitted.ok).toBe(true);
  const apply = applyHandler(ports, (_unit, after) =>
    ok(PARTITION > after ? [PARTITION] : []),
  );
  const ran = await runUnit(ports, { name: "apply", timeoutMs: 30_000 }, (u) =>
    apply(u, { job: APPLY_JOB, dueAt: at }),
  );
  expect(ran.ok).toBe(true);
}

test("a repo copy confirmed inside the bound is never served as current after a pull_request opened delivery is applied", async () => {
  const { ports, context, close } = fixture();
  try {
    const confirmedAt = ports.clock.now();
    await confirmRepo(ports, context, [1], confirmedAt);
    ports.advance(MINUTE);
    await applyPullDelivery(ports, context, "pr-2-opened", "opened", 2);

    let upstreamCalls = 0;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        upstreamCalls++;
        return ok({ writes: [], notModified: true });
      }),
    );
    const now = ports.clock.now();
    const answer = await read(
      { ...context, deadlineAt: now + 500 },
      host("a"),
      {
        targets: [REPO_TARGET],
        notOlderThan: now - 15 * MINUTE,
      },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    // Before any re-read, the hub must either include PR #2 or answer stale.
    const listed: number[] = body.targets[0]?.facts?.openPulls?.value ?? [];
    const stale =
      Array.isArray(body.failures) &&
      body.failures.some((entry: { index: number }) => entry.index === 0);
    expect(listed.includes(2) || stale).toBe(true);
    expect(body.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-pending" },
    ]);
    expect(body.targets[0]).not.toHaveProperty("readDueAt");
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");
    expect(upstreamCalls).toBe(0);
  } finally {
    close();
  }
});

test("a repo copy whose marked re-read missed an opened pull request is refreshed or answered stale until the listing names it", async () => {
  const { ports, context, close } = fixture();
  try {
    const confirmedAt = ports.clock.now();
    await confirmRepo(ports, context, [1], confirmedAt);
    ports.advance(MINUTE);
    await applyPullDelivery(ports, context, "pr-2-opened", "opened", 2);

    // The background marked re-read runs too early and returns the old listing.
    ports.advance(10_000);
    const earlyAt = ports.clock.now();
    const earlyReader = upstream(async () =>
      ok({
        writes: [
          {
            target: "repo",
            kind: "repo",
            facts: [
              { fact: "slug", value: REPO, version: earlyAt },
              { fact: "defaultBranch", value: "main", version: earlyAt },
              { fact: "openPulls", value: [1], version: earlyAt },
            ],
          },
        ],
        notModified: false,
      }),
    );
    const marked = markedHandler(ports, earlyReader, () => ok([REPO]));
    expect(
      await marked(
        {
          unit: "marked",
          signal: new AbortController().signal,
          deadlineAt: earlyAt + 60_000,
        },
        { job: MARKED_JOB, dueAt: earlyAt },
      ),
    ).toEqual(ok(undefined));

    // Even with readDueAt cleared, the hub still does not serve [1] as current.
    ports.advance(MINUTE);
    const readAt = ports.clock.now();
    const stillLagging = hostWorldReader(ports, earlyReader);
    const laggedAnswer = await stillLagging(
      { ...context, deadlineAt: readAt + 1_500 },
      host("a"),
      { targets: [REPO_TARGET], notOlderThan: readAt - 15 * MINUTE },
    );
    expect(laggedAnswer.ok).toBe(true);
    if (!laggedAnswer.ok) return;
    const laggedBody = JSON.parse(laggedAnswer.value.body);
    expect(laggedBody.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);

    // Once the upstream listing catches up and includes PR #2, a read serves it.
    ports.advance(20_000);
    const caughtUpAt = ports.clock.now();
    const caughtUpReader = upstream(async () =>
      ok({
        writes: [
          {
            target: "repo",
            kind: "repo",
            facts: [
              { fact: "slug", value: REPO, version: caughtUpAt },
              { fact: "defaultBranch", value: "main", version: caughtUpAt },
              { fact: "openPulls", value: [1, 2], version: caughtUpAt },
            ],
          },
        ],
        notModified: false,
      }),
    );
    expect(
      await markedHandler(ports, caughtUpReader, () => ok([REPO]))(
        {
          unit: "marked",
          signal: new AbortController().signal,
          deadlineAt: caughtUpAt + 60_000,
        },
        { job: MARKED_JOB, dueAt: caughtUpAt },
      ),
    ).toEqual(ok(undefined));

    const freshAnswer = await hostWorldReader(ports, caughtUpReader)(
      { ...context, deadlineAt: caughtUpAt + 1_500 },
      host("a"),
      { targets: [REPO_TARGET], notOlderThan: caughtUpAt - 15 * MINUTE },
    );
    expect(freshAnswer.ok).toBe(true);
    if (!freshAnswer.ok) return;
    const freshBody = JSON.parse(freshAnswer.value.body);
    expect(freshBody.failures).toBeUndefined();
    expect(freshBody.targets[0]?.facts?.openPulls?.value).toEqual([1, 2]);
  } finally {
    close();
  }
});

test("a labeled delivery on an open pull request missing from openPulls refreshes the repo copy instead of serving it stale", async () => {
  const { ports, context, close } = fixture();
  try {
    const confirmedAt = ports.clock.now();
    await confirmRepo(ports, context, [1], confirmedAt);
    ports.advance(MINUTE);
    await applyPullDelivery(ports, context, "pr-3-labeled", "labeled", 3, [
      "jig:drive",
    ]);

    const now = ports.clock.now();
    let refreshed = 0;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        refreshed++;
        return ok({
          writes: [
            {
              target: "repo",
              kind: "repo",
              facts: [
                { fact: "slug", value: REPO, version: now },
                { fact: "defaultBranch", value: "main", version: now },
                { fact: "openPulls", value: [1, 3], version: now },
              ],
            },
          ],
          notModified: false,
        });
      }),
    );
    const answer = await read(
      { ...context, deadlineAt: now + 1_500 },
      host("a"),
      { targets: [REPO_TARGET], notOlderThan: now - 15 * MINUTE },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(refreshed).toBe(1);
    expect(body.failures).toBeUndefined();
    expect(body.targets[0]?.facts?.openPulls?.value).toEqual([1, 3]);
  } finally {
    close();
  }
});

test("a previously confirmed open pull request dropped by a later repo read keeps the repo copy stale until a close supersedes it", async () => {
  const { ports, context, close } = fixture();
  try {
    const firstAt = ports.clock.now();
    await confirmRepo(ports, context, [1, 2], firstAt);
    // Later repo read confirms only [1]: PR #2 is missing from the listing,
    // though its own copy still says open. Its confirmation predates the
    // later repo read, which does not make the omission current.
    ports.advance(2 * MINUTE);
    const secondAt = ports.clock.now();
    await confirmRepo(ports, context, [1], secondAt);

    let upstreamCalls = 0;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        upstreamCalls++;
        return ok({ writes: [], notModified: true });
      }),
    );
    const now = ports.clock.now();
    const answer = await read(
      { ...context, deadlineAt: now + 1_500 },
      host("a"),
      { targets: [REPO_TARGET], notOlderThan: now - 15 * MINUTE },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(upstreamCalls).toBe(1);
    expect(body.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");

    // A close delivery supersedes the outstanding mismatch: the row leaves the
    // open set, and the listing serves as current again.
    await applyPullDelivery(ports, context, "pr-2-closed", "closed", 2);
    ports.advance(MINUTE);
    const closedAt = ports.clock.now();
    const closedReader = upstream(async () =>
      ok({
        writes: [
          {
            target: "repo",
            kind: "repo",
            facts: [
              { fact: "slug", value: REPO, version: closedAt },
              { fact: "defaultBranch", value: "main", version: closedAt },
              { fact: "openPulls", value: [1], version: closedAt },
            ],
          },
        ],
        notModified: false,
      }),
    );
    expect(
      await markedHandler(ports, closedReader, () => ok([REPO]))(
        {
          unit: "marked",
          signal: new AbortController().signal,
          deadlineAt: closedAt + 60_000,
        },
        { job: MARKED_JOB, dueAt: closedAt },
      ),
    ).toEqual(ok(undefined));

    const stillCurrent = await hostWorldReader(ports, closedReader)(
      { ...context, deadlineAt: closedAt + 1_500 },
      host("a"),
      { targets: [REPO_TARGET], notOlderThan: closedAt - 15 * MINUTE },
    );
    expect(stillCurrent.ok).toBe(true);
    if (!stillCurrent.ok) return;
    const closedBody = JSON.parse(stillCurrent.value.body);
    expect(closedBody.failures).toBeUndefined();
    expect(closedBody.targets[0]?.facts?.openPulls?.value).toEqual([1]);
  } finally {
    close();
  }
});

test("a delivery that marks the repo while its inline refresh runs answers stale with the pending mark", async () => {
  const { ports, context, close } = fixture();
  try {
    const confirmedAt = ports.clock.now();
    await confirmRepo(ports, context, [1], confirmedAt);
    ports.advance(MINUTE);
    const now = ports.clock.now();
    let applied = false;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        if (!applied) {
          applied = true;
          // A delivery lands after the marked repo's copy was fetched but
          // while its inline refresh is running.
          await applyPullDelivery(ports, context, "pr-2-opened", "opened", 2);
        }
        return ok({ writes: [], notModified: true });
      }),
    );
    const answer = await read(
      { ...context, deadlineAt: now + 1_500 },
      host("a"),
      { targets: [REPO_TARGET], notOlderThan: now },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(body.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-pending" },
    ]);
    expect(body.targets[0]).not.toHaveProperty("readDueAt");
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");
  } finally {
    close();
  }
});

test("a copy-only read reports a lagging repository listing as stale instead of current", async () => {
  const { ports, context, close } = fixture();
  try {
    await confirmRepo(ports, context, [1, 2], ports.clock.now());
    // The later repo read drops PR #2 while its own copy still says open.
    ports.advance(2 * MINUTE);
    await confirmRepo(ports, context, [1], ports.clock.now());
    let upstreamCalls = 0;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        upstreamCalls++;
        return ok({ writes: [], notModified: true });
      }),
    );
    const now = ports.clock.now();
    const answer = await read(
      { ...context, deadlineAt: now + 1_500 },
      host("a"),
      {
        targets: [REPO_TARGET],
        notOlderThan: now - 15 * MINUTE,
        copyOnly: true,
      },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    // Copy-only never reads upstream, but it still answers the copy stale and
    // schedules the background read the lag needs.
    expect(upstreamCalls).toBe(0);
    expect(body.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);
    expect(body.targets[0]).not.toHaveProperty("readDueAt");
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");
  } finally {
    close();
  }
});

test("a repository listing every open pull past one page of open rows is current", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = ports.clock.now();
    const openPulls = Array.from({ length: MOST + 1 }, (_, index) => index + 1);
    await confirmRepoInBatches(ports, context, openPulls, at);

    let upstreamCalls = 0;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        upstreamCalls++;
        return ok({ writes: [], notModified: true });
      }),
    );
    const answer = await read(
      { ...context, deadlineAt: at + 1_500 },
      host("a"),
      {
        targets: [REPO_TARGET],
        notOlderThan: at - 15 * MINUTE,
        copyOnly: true,
      },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    // Past the first page of open rows the listing is still checked in full,
    // so a listing that names every open pull stays current.
    expect(upstreamCalls).toBe(0);
    expect(body.failures).toBeUndefined();
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");
    expect(body.targets[0]?.facts?.openPulls?.value).toHaveLength(MOST + 1);
  } finally {
    close();
  }
});

test("an open pull the listing omits on its last page keeps the repo copy stale", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = ports.clock.now();
    const openPulls = Array.from({ length: MOST + 1 }, (_, index) => index + 1);
    // The listing omits the pull whose target sorts last, so the page that
    // holds it is not the first.
    const last = openPulls
      .map((number) => `pull:${number}`)
      .sort()
      .at(-1);
    await confirmRepoInBatches(
      ports,
      context,
      openPulls,
      at,
      openPulls.filter((number) => `pull:${number}` !== last),
    );

    const read = hostWorldReader(
      ports,
      upstream(async () => ok({ writes: [], notModified: true })),
    );
    const answer = await read(
      { ...context, deadlineAt: at + 1_500 },
      host("a"),
      {
        targets: [REPO_TARGET],
        notOlderThan: at - 15 * MINUTE,
        copyOnly: true,
      },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(body.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");
  } finally {
    close();
  }
});

test("an open pull applied after the listing keeps the repo copy stale whatever its version", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = ports.clock.now();
    const listed = Array.from({ length: MOST }, (_, index) => index + 1);
    await confirmRepoInBatches(ports, context, listed, at);
    // A delivery lands after the listing, so its pull's row is the newest in
    // the partition and no version-ordered cursor would reach it again: the
    // check still sees it because it reads the whole open set at once.
    const later = at + MINUTE;
    const applied = await ports.storage.run(context, PARTITION, writeWorld, {
      writes: [
        {
          target: `pull:${MOST + 1}`,
          kind: "pull",
          open: { value: true, version: later },
          facts: [{ fact: "state", value: "open", version: later }],
        },
      ],
      read: { at: later, swept: false },
      now: later,
      applied: [],
    });
    expect(applied.ok).toBe(true);

    const read = hostWorldReader(
      ports,
      upstream(async () => ok({ writes: [], notModified: true })),
    );
    const answer = await read(
      { ...context, deadlineAt: later + 1_500 },
      host("a"),
      {
        targets: [REPO_TARGET],
        notOlderThan: later - 15 * MINUTE,
        copyOnly: true,
      },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(body.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);
    expect(body.targets[0]).not.toHaveProperty("openPullsBehind");
  } finally {
    close();
  }
});
