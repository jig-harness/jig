/**
 * How the tick settles the failure ledger's rows of its own: a tick that
 * exits 0 clears its row only once the exit is final, so a failure that
 * never stops keeps its streak, and the sweep's row goes once the machine
 * lists a single repository.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  FAILURE_DEFAULTS,
  readFailures,
  recordFailure,
} from "../lib/failures.ts";
import type { MachineConfig } from "../lib/machine-config.ts";
import { hostNoticeKeys } from "../lib/failure-notices.ts";
import { ORCA_CARD, recordKey } from "../lib/notice-records.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import type { TickContext } from "../lib/tick-context.ts";
import { tickFailure } from "../lib/tick-failure.ts";
import { finalizeTickFailure, settleFailures } from "../lib/tick-settle.ts";
import type { TickReceipt } from "../receipts.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function world(listed: string[]): {
  root: string;
  context: TickContext;
  receipt: TickReceipt;
} {
  const root = mkdtempSync(join(tmpdir(), "dispatch-settle-"));
  roots.push(root);
  const machine = {
    repositories: listed.map((path) => ({
      path,
      stages: ["notify"],
      owner: true,
    })),
  } as unknown as MachineConfig;
  const context = {
    options: { apply: true, machine, repos: listed },
    apply: { root },
  } as unknown as TickContext;
  const receipt = {
    exitStatus: 0,
    repos: listed.map((path) => ({
      path,
      slug: `o/${path.slice(1)}`,
      refused: null,
      records: [],
      unplaced: [],
    })),
  } as unknown as TickReceipt;
  return { root, context, receipt };
}

const SWEEP = {
  repo: "",
  key: "ticks sweep",
  kind: "tick" as const,
  target: "ticks of several repositories",
};

describe("the tick's own failure row", () => {
  it("keeps its streak when the exit is 0 at the close and 1 once the dashboard's line is written", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    const first = recordFailure(
      SWEEP,
      "the line failed",
      Date.now() - 1000,
      FAILURE_DEFAULTS,
      root,
    );
    settleFailures(receipt, context);
    expect(readFailures(undefined, root).map((r) => r.count)).toEqual([1]);
    receipt.exitStatus = 1;
    finalizeTickFailure(receipt, context);
    const [row] = readFailures(undefined, root);
    expect(row?.count).toBe(2);
    expect(row?.firstAt).toBe(first.firstAt);
  });

  it("clears the row once the exit holds at 0", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    recordFailure(SWEEP, "the line failed", Date.now(), FAILURE_DEFAULTS, root);
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    expect(readFailures(undefined, root)).toEqual([]);
  });

  it("retires the sweep's row once a single repository is listed", () => {
    const { root, context, receipt } = world(["/a"]);
    recordFailure(SWEEP, "the line failed", Date.now(), FAILURE_DEFAULTS, root);
    settleFailures(receipt, context);
    expect(readFailures(undefined, root)).toEqual([]);
  });
});

/** A wake-up's own row, failed three times in a row so it escalates. */
function failingWakeUp(root: string, path: string): void {
  for (let i = 3; i >= 1; i--)
    recordFailure(
      {
        repo: "",
        key: `ticks ${path}`,
        kind: "tick",
        target: `ticks of o${path}`,
      },
      "the outcome log was not written",
      Date.now() - i * 60_000,
      FAILURE_DEFAULTS,
      root,
    );
}

/** A tick of `path` alone, with the machine listing every repository of `listed`. */
function wakeUp(
  listed: string[],
  path: string,
  root: string,
): { context: TickContext; receipt: TickReceipt } {
  const { context, receipt } = world(listed);
  (context as unknown as { apply: { root: string } }).apply.root = root;
  (context.options as unknown as { repos: string[] }).repos = [path];
  receipt.repos = receipt.repos.filter((r) => r.path === path);
  return { context, receipt };
}

describe("a wake-up's row after a sweep that read its repository", () => {
  it("is quiet once the sweep exits 0: it keeps its count and nothing escalates it", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    const [row] = readFailures(undefined, root);
    expect(row?.count).toBe(3);
    expect(row?.quietAt).not.toBeNull();
    expect(receipt.failures).toBeUndefined();
  });

  it("releases the suppression of its notice, told at another repository's home", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    const [key] = hostNoticeKeys(readFailures(undefined, root));
    const db = stateDb(root);
    db.query(
      "INSERT INTO notices (repo, key, target, workspace, at, lasting) VALUES (?, ?, ?, ?, ?, 0)",
    ).run("o/b", key as string, "t", "w", new Date().toISOString());
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    const left = db.query("SELECT key FROM notices").all();
    expect(left).toEqual([]);
  });

  it("releases its notice's suppression on every channel, and no other notice's", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    const [key] = hostNoticeKeys(readFailures(undefined, root));
    const db = stateDb(root);
    const insert = db.query(
      "INSERT INTO notices (repo, key, target, workspace, at, lasting, channel) VALUES (?, ?, 't', 'w', ?, 0, ?)",
    );
    const at = new Date().toISOString();
    insert.run("o/b", key as string, at, ORCA_CARD);
    insert.run("o/a", recordKey("slack", key as string), at, "slack");
    insert.run(
      "o/a",
      recordKey("slack", "o/a PR #7 ready at abc"),
      at,
      "slack",
    );
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    expect(db.query("SELECT key FROM notices").all()).toEqual([
      { key: "slack:o/a PR #7 ready at abc" },
    ]);
  });

  it("counts on from its kept count and escalates again when the next wake-up fails", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    const wake = wakeUp(["/a", "/b"], "/a", root);
    wake.receipt.exitStatus = 1;
    wake.receipt.lineFailed = "disk full";
    settleFailures(wake.receipt, wake.context);
    const [row] = readFailures(undefined, root);
    expect(row?.count).toBe(4);
    expect(row?.quietAt).toBeNull();
    expect(row?.renewals).toBe(1);
    expect([...hostNoticeKeys(readFailures(undefined, root))][0]).toContain(
      "(again 1)",
    );
    expect(wake.receipt.failures?.escalated.map((e) => e.key)).toEqual([
      "ticks /a",
    ]);
  });

  it("is cleared by a wake-up of its repository that exits 0", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    const wake = wakeUp(["/a", "/b"], "/a", root);
    settleFailures(wake.receipt, wake.context);
    finalizeTickFailure(wake.receipt, wake.context);
    expect(readFailures(undefined, root)).toEqual([]);
  });

  it("stays escalated when its repository's turn failed in that sweep", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    (receipt.repos[0] as unknown as { refused: string }).refused = "refused";
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    const wakeRow = readFailures(undefined, root).find(
      (r) => r.key === "ticks /a",
    );
    expect(wakeRow?.quietAt).toBeNull();
    expect(receipt.failures?.escalated.map((e) => e.key)).toContain("ticks /a");
  });

  it("stays escalated after a sweep that exits 1", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    failingWakeUp(root, "/a");
    receipt.exitStatus = 1;
    receipt.lineFailed = "disk full";
    settleFailures(receipt, context);
    const wakeRow = readFailures(undefined, root).find(
      (r) => r.key === "ticks /a",
    );
    expect(wakeRow?.quietAt).toBeNull();
  });
});

describe("why a tick failed", () => {
  it("keeps a repository's stage defect and its reason as the repository's failure", () => {
    const { root, context, receipt } = world(["/a"]);
    const repo = receipt.repos[0] as unknown as { stageDefects: unknown[] };
    repo.stageDefects = [
      {
        code: "defect",
        phase: "apply",
        stage: "notify",
        reason: "notify threw",
      },
    ];
    settleFailures(receipt, context);
    const rows = readFailures(undefined, root);
    expect(rows.map((r) => r.kind)).toEqual(["repository"]);
    expect(rows[0]?.reason).toContain("notify threw");
  });

  it("names the dashboard line's failure for an otherwise successful tick", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    settleFailures(receipt, context);
    receipt.exitStatus = 1;
    receipt.lineFailed = "disk full";
    finalizeTickFailure(receipt, context);
    const [row] = readFailures(undefined, root);
    expect(row?.reason).toContain("disk full");
    expect(row?.reason).not.toContain("no cause");
  });
});

describe("whether a tick failed", () => {
  it("counts an individually unreadable claim, ledger or marker as a failed tick", async () => {
    const { root, context, receipt } = world(["/a"]);
    Object.assign(context, { launches: [], nowMs: Date.now() });
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { settleOutcomes } from ${JSON.stringify(join(import.meta.dir, "../lib/tick-settle.ts"))};
const context = ${JSON.stringify(context)};
const receipt = ${JSON.stringify(receipt)};
const before = await settleOutcomes(receipt, context, undefined);
receipt.repos[0].unplaced.push({ target: "PR #4", record: "forge", reason: "its ledger did not read", readFailed: true });
console.log(JSON.stringify([before, await settleOutcomes(receipt, context, undefined)]));`,
      ],
      {
        env: { ...process.env, HOME: root, USERPROFILE: root },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    await expectSpawnExited(child, 0);
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual([
      false,
      true,
    ]);
  });
});

describe("a repository whose read a failed call stopped", () => {
  /** The forge's record of `/a`, failed as `failure`. */
  function failedRead(receipt: TickReceipt, failure: Record<string, string>) {
    const [repo] = receipt.repos;
    if (repo === undefined) throw new Error("no repository");
    repo.records.push({
      record: "forge",
      source: "gh o/a",
      ok: false,
      detail: "the pull requests cannot be read",
      failure: failure as never,
    });
  }

  /** One all-refused tick of `/a`, unhealthy solely because every read was refused. */
  function allRefusedTick(
    root: string,
    failure: Record<string, string>,
  ): { context: TickContext; receipt: TickReceipt } {
    const { context, receipt } = world(["/a"]);
    (context as unknown as { apply: { root: string } }).apply.root = root;
    const [repo] = receipt.repos;
    if (repo === undefined) throw new Error("no repository");
    repo.refused = "the repository lookup waits";
    repo.refusedBy = failure as never;
    receipt.exitStatus = 1;
    return { context, receipt };
  }

  /** Whether `settleOutcomes` fails the tick for each receipt, run where the ledger under `root` is the state's. */
  async function tickFails(
    root: string,
    context: TickContext,
    receipts: TickReceipt[],
  ): Promise<boolean[]> {
    Object.assign(context, { launches: [], nowMs: Date.now() });
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { settleOutcomes } from ${JSON.stringify(join(import.meta.dir, "../lib/tick-settle.ts"))};
const context = ${JSON.stringify(context)};
const out = [];
for (const receipt of ${JSON.stringify(receipts)}) out.push(await settleOutcomes(receipt, context, undefined));
console.log(JSON.stringify(out));`,
      ],
      {
        env: { ...process.env, HOME: root, USERPROFILE: root },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    await expectSpawnExited(child, 0);
    return JSON.parse(await new Response(child.stdout).text());
  }

  it("does not fail the tick for a wait under its threshold, and fails it at the threshold or for a refusal", async () => {
    const until = new Date(Date.now() + 600_000).toISOString();
    const limited = world(["/a"]);
    failedRead(limited.receipt, { class: "rate-limited", until });
    const down = world(["/a"]);
    failedRead(down.receipt, { class: "unreachable" });
    const refused = world(["/a"]);
    failedRead(refused.receipt, { class: "unauthorized" });
    expect(
      await tickFails(limited.root, limited.context, [
        limited.receipt,
        down.receipt,
        refused.receipt,
      ]),
    ).toEqual([false, false, true]);
    // Two failures in a row already: the third reaches failures.notify_after.
    for (const _ of [1, 2])
      recordFailure(
        { repo: "/a", key: "repository", kind: "repository", target: "o/a" },
        "no answer",
        Date.now(),
        FAILURE_DEFAULTS,
        limited.root,
      );
    expect(
      await tickFails(limited.root, limited.context, [
        limited.receipt,
        down.receipt,
      ]),
    ).toEqual([false, true]);
  });

  it("neither counts nor clears a rate limit before its reset, and tells a refused credential at once", () => {
    const { root, context, receipt } = world(["/a"]);
    recordFailure(
      { repo: "/a", key: "repository", kind: "repository", target: "o/a" },
      "no answer",
      Date.now(),
      FAILURE_DEFAULTS,
      root,
    );
    failedRead(receipt, {
      class: "rate-limited",
      until: new Date(Date.now() + 600_000).toISOString(),
    });
    settleFailures(receipt, context);
    expect(
      readFailures(undefined, root).find((r) => r.kind === "repository")?.count,
    ).toBe(1);

    const other = world(["/b"]);
    const [repo] = other.receipt.repos;
    if (repo === undefined) throw new Error("no repository");
    repo.refused = "the forge cannot say which repository this is";
    repo.refusedBy = { class: "unauthorized" };
    settleFailures(other.receipt, other.context);
    const row = readFailures(undefined, other.root).find(
      (r) => r.kind === "repository",
    );
    expect(row?.count).toBe(FAILURE_DEFAULTS.notifyAfter);
    expect(other.receipt.failures?.escalated.map((e) => e.kind)).toContain(
      "repository",
    );
  });

  it("keeps an all-refused pre-reset rate limit out of the tick's own alert streak", () => {
    const { root } = world(["/a"]);
    for (let i = 0; i <= FAILURE_DEFAULTS.notifyAfter; i++) {
      const { context, receipt } = allRefusedTick(root, {
        class: "rate-limited",
        until: new Date(Date.now() + 600_000).toISOString(),
      });
      settleFailures(receipt, context, true);
      expect(context.tickSettledExit).toBeUndefined();
      finalizeTickFailure(receipt, context);
      expect(
        readFailures(undefined, root).filter((r) => r.kind === "tick"),
      ).toEqual([]);
      expect(receipt.exitStatus).toBe(1);
    }
  });

  it("counts a dashboard failure after a quota wait without clearing the streak", () => {
    const { root } = world(["/a"]);
    const failure = {
      class: "rate-limited",
      until: new Date(Date.now() + 600_000).toISOString(),
    };
    const first = allRefusedTick(root, { class: "unreachable" });
    settleFailures(first.receipt, first.context, true);

    const waiting = allRefusedTick(root, failure);
    settleFailures(waiting.receipt, waiting.context, true);
    finalizeTickFailure(waiting.receipt, waiting.context);
    const count = () =>
      readFailures(undefined, root).find((row) => row.kind === "tick")?.count;
    expect(count()).toBe(1);

    waiting.receipt.lineFailed = "disk full";
    finalizeTickFailure(waiting.receipt, waiting.context);
    finalizeTickFailure(waiting.receipt, waiting.context);
    expect(count()).toBe(2);
    expect(
      readFailures(undefined, root).find((row) => row.kind === "tick")?.reason,
    ).toContain("disk full");

    const next = allRefusedTick(root, { class: "unreachable" });
    settleFailures(next.receipt, next.context, true);
    finalizeTickFailure(next.receipt, next.context);
    expect(count()).toBe(3);
  });

  it("records the quota wait on the receipt, so its reader names the cause the ledger names", () => {
    const { root } = world(["/a"]);
    const waiting = allRefusedTick(root, {
      class: "rate-limited",
      until: new Date(Date.now() + 600_000).toISOString(),
    });
    settleFailures(waiting.receipt, waiting.context, true);
    expect(waiting.receipt.quotaWait).toBe(true);
    waiting.receipt.lineFailed = "disk full";
    finalizeTickFailure(waiting.receipt, waiting.context);
    const why = tickFailure(waiting.receipt);
    expect(why).toContain("the dashboard line was not written: disk full");
    expect(
      readFailures(undefined, root).find((row) => row.kind === "tick")?.reason,
    ).toBe(why);
  });

  it("counts the all-refused exit once the rate limit's reset has passed", () => {
    const { root } = world(["/a"]);
    const { context, receipt } = allRefusedTick(root, {
      class: "rate-limited",
      until: new Date(Date.now() - 1000).toISOString(),
    });
    settleFailures(receipt, context, true);
    expect(
      readFailures(undefined, root).find((r) => r.kind === "tick")?.count,
    ).toBe(1);
  });

  it("counts another exit-1 cause over the same pre-reset reads", () => {
    const { root } = world(["/a"]);
    const { context, receipt } = allRefusedTick(root, {
      class: "rate-limited",
      until: new Date(Date.now() + 600_000).toISOString(),
    });
    receipt.lineFailed = "disk full";
    settleFailures(receipt, context);
    expect(
      readFailures(undefined, root).find((r) => r.kind === "tick")?.count,
    ).toBe(1);
  });
});

describe("a sweep of two repositories, one item's read of which was answered not-found", () => {
  /** The first repository's parked thread, answered not-found, as its turn reports it. */
  function absent(receipt: TickReceipt): void {
    receipt.repos[0]?.unplaced.push({
      target: "PR #7",
      reason:
        "stopped 8 (parked), and the answers to thread t could not be read",
      readFailed: true,
      failure: { class: "not-found", absence: true },
    } as never);
  }

  it("adds no row and tells nobody, and retires the rows an earlier failure left", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    recordFailure(
      { repo: "/a", key: "repository", kind: "repository", target: "o/a" },
      "no answer",
      Date.now(),
      FAILURE_DEFAULTS,
      root,
    );
    absent(receipt);
    settleFailures(receipt, context);
    finalizeTickFailure(receipt, context);
    expect(readFailures(undefined, root)).toEqual([]);
    expect(receipt.repos[0]?.unplaced[0]?.failure?.class).toBe("not-found");
  });

  it("still fails the turn of a repository whose other read was refused", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    absent(receipt);
    receipt.repos[0]?.unplaced.push({
      target: "PR #8",
      reason: "its ledger did not read",
      readFailed: true,
      failure: { class: "unauthorized" },
    } as never);
    settleFailures(receipt, context);
    const rows = readFailures(undefined, root);
    expect(rows.map((r) => r.kind)).toEqual(["repository"]);
    expect(rows[0]?.reason).toContain("PR #8");
  });

  it("fails the turn for another item's not-found, such as a base branch that is gone", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    receipt.repos[0]?.unplaced.push({
      target: "PR #7",
      reason: "the head of its base branch does not read",
      readFailed: true,
      failure: { class: "not-found" },
    } as never);
    settleFailures(receipt, context);
    expect(readFailures(undefined, root).map((r) => r.kind)).toEqual([
      "repository",
    ]);
  });

  it("fails the turn of a repository whose own record was answered not-found", () => {
    const { root, context, receipt } = world(["/a", "/b"]);
    receipt.repos[0]?.records.push({
      record: "forge",
      source: "the forge",
      ok: false,
      detail: "not found",
      failure: { class: "not-found" },
    } as never);
    settleFailures(receipt, context);
    expect(readFailures(undefined, root).map((r) => r.kind)).toEqual([
      "repository",
    ]);
  });
});

describe("the state database's retention", () => {
  it("removes a pickup read past its reuse window when the tick settles", async () => {
    const { root, context, receipt } = world(["/a"]);
    Object.assign(context, { launches: [], nowMs: Date.now() });
    const db = stateDb(root);
    db.query(
      "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES ('stale', '1', 5)",
    ).run();
    closeStateDb(root);
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { settleOutcomes } from ${JSON.stringify(join(import.meta.dir, "../lib/tick-settle.ts"))};
await settleOutcomes(${JSON.stringify(receipt)}, ${JSON.stringify(context)}, undefined);`,
      ],
      {
        env: { ...process.env, HOME: root, USERPROFILE: root },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    await expectSpawnExited(child, 0);
    const left = stateDb(root)
      .query("SELECT key FROM pickup_reads WHERE key = 'stale'")
      .all();
    expect(left).toEqual([]);
  });
});
