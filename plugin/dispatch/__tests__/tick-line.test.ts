/**
 * The line a tick from the machine file leaves in the state database, over the
 * fake forge and a fake `orca`: what the dashboard shows comes from a real
 * tick's reads. A tick for some of the machine file's repositories replaces
 * their part of the line, one for a repository it does not list leaves the
 * line as it was, and a tick whose line cannot be written still launches, and
 * says so on its receipt.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { hostname } from "node:os";
import { scopedStateDir } from "../../skills/drive-pr/__tests__/scoped-state-dir.ts";
import { writeDriverRecord } from "../../skills/drive-pr/scripts/lib/ledger-stop.ts";
import { cloneId } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { worktreePathKey } from "../../skills/drive-pr/scripts/lib/state/actor.ts";
import {
  leaseRef,
  treeLeaseRef,
  readLease,
  readTreeLease,
} from "../../skills/drive-pr/scripts/lib/state/lease.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump, load } from "../../shared/yaml.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import {
  takeObserveLock,
  takeRepositoryLock,
  type TickReceipt,
} from "../receipts.ts";
import {
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  dispatchState,
  machineFile,
  waitFor,
  exitWritten,
  recordIds,
} from "./launch-fixtures.ts";
import { endHolder, holdLock } from "./host-driver-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`;

const HEAD = "feature/7-parked";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** Where a repository's observe lock lives, as `receipts.ts` names it. */
function observeLock(w: World, path: string): string {
  const digest = createHash("sha256").update(resolve(path)).digest("hex");
  return join(dispatchState(w), "observe", `${digest.slice(0, 16)}.lock`);
}

/** A quota-parked PR #7 whose workspace exists. */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setPrs("open", [openPr(7, HEAD)]);
  w.setComments(7, [ledgerComment(701, stoppedLedger(7, 16))]);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  return w;
}

function parkedComment(pr: number) {
  return ledgerComment(
    pr * 100 + 1,
    stoppedLedger(pr, 8, {
      parked: [
        {
          key: "F1",
          kind: "finding",
          reason: "Choose a retry budget",
          round: 2,
          at: "2026-10-30T21:00:00.000Z",
          class: "design-choice",
          record: "Choose a retry budget",
        },
      ],
    }),
  );
}

function database(w: World): Database {
  return new Database(join(dispatchState(w), "state.sqlite"));
}

function storedLine(
  w: World,
): { line: LineSnapshot; receipt: TickReceipt } | null {
  const db = database(w);
  try {
    const row = db
      .query("SELECT line, receipt FROM tick_line WHERE id = 1")
      .get() as { line: string; receipt: string } | null;
    return row === null
      ? null
      : {
          line: JSON.parse(row.line) as LineSnapshot,
          receipt: JSON.parse(row.receipt) as TickReceipt,
        };
  } finally {
    db.close();
  }
}

/** The need rows of the outcome log, in the order they were written. */
function needRows(w: World): Array<{
  event: string;
  target: string;
  reason: string;
  at: string;
  release?: string;
}> {
  const db = database(w);
  try {
    return (
      db
        .query(
          "SELECT row FROM log WHERE json_extract(row, '$.event') IN ('need-opened', 'need-closed') ORDER BY seq",
        )
        .all() as Array<{ row: string }>
    ).map((r) => JSON.parse(r.row));
  } finally {
    db.close();
  }
}

async function tick(
  w: World,
  exit = 0,
  env: Record<string, string> = {},
): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"], undefined, env);
  expectSpawnExit(r, exit);
  return JSON.parse(r.stdout) as TickReceipt;
}

describe("the line a tick leaves", () => {
  it("lists a driver started by hand, counts it on its account's slots, and frees them once its process is gone", async () => {
    const w = fixture();
    machineFile(w, [{ ...account(w, "a", "a@example.com"), max: 1 }]);
    const root = w.env.DRIVE_PR_STATE_DIR as string;
    // A driver of another pull request no launch record started, billing a.
    holdLock(root, 99, join(w.root, "hand-tree"), "a@example.com");
    const full = await tick(w);
    expect(full.repos[0]?.launches).toEqual([
      expect.objectContaining({
        target: "PR #7",
        outcome: "waits",
        detail: expect.stringContaining("no account has a free slot"),
      }),
    ]);
    const line = storedLine(w)?.line;
    expect(line?.accounts).toEqual([
      expect.objectContaining({ name: "a", cap: 1, held: 1 }),
    ]);
    expect(line?.drivers).toEqual([
      expect.objectContaining({
        pr: 99,
        account: "a",
        identity: "a@example.com",
        startedBy: "unrecorded",
        record: null,
      }),
    ]);
    const printed = await w.dispatch(["line", "--json"]);
    expectSpawnExit(printed, 0);
    expect(JSON.parse(printed.stdout).value.line.drivers).toEqual(
      line?.drivers,
    );

    endHolder(root, 99);
    const freed = await tick(w);
    expect(freed.repos[0]?.launches).toContainEqual(
      expect.objectContaining({ target: "PR #7", outcome: "launched" }),
    );
    expect(storedLine(w)?.line.drivers).toEqual([]);
    await waitFor("the re-armed drive's wrapper exits", () => {
      const ids = recordIds(w);
      return ids.length > 0 && ids.every((id) => exitWritten(w, id));
    });
  });

  it("reconciles a hand-armed released dead driver before planning and leaves no lease", async () => {
    const w = fixture();
    const leaf = scopedStateDir(w.env.DRIVE_PR_STATE_DIR as string, w.repo);
    const actor = `wt-${worktreePathKey(w.repo)}`;
    const started = "2026-10-30T20:00:00.000Z";
    const ledger = stoppedLedger(7, undefined);
    ledger.driver = {
      ...ledger.driver,
      actor,
      clone: cloneId(leaf),
      started,
      recoveryVersion: 1,
      position: 0,
      state: "running",
    };
    w.setComments(7, [ledgerComment(701, ledger)]);
    const child = Bun.spawn([process.execPath, "-e", ""], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(
      {
        exitCode: await child.exited,
        stdout: await new Response(child.stdout).text(),
        stderr: await new Response(child.stderr).text(),
      },
      0,
    );
    writeDriverRecord(leaf, "7", {
      worktree: w.repo,
      started,
      pid: child.pid,
      host: hostname(),
      released: true,
    });
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
    // Before the reconciliation a report reads the dead driver as one to take over.
    const report = await w.dispatch(["--json"]);
    expectSpawnExit(report, 0);
    expect(JSON.parse(report.stdout).repos[0].actions).toContainEqual(
      expect.objectContaining({
        stage: "rearm",
        takeoverGone: expect.stringContaining("no longer runs"),
      }),
    );
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["notify"]);
    const notifyOnly = await tick(w);
    expect(notifyOnly.repos[0]?.actions).toContainEqual(
      expect.objectContaining({ target: "PR #7", stage: "rearm" }),
    );
    expect(notifyOnly.repos[0]?.launches).toEqual([]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm"]);
    const applied = await tick(w);
    expect(applied.repos[0]?.actions).toContainEqual(
      expect.objectContaining({
        target: "PR #7",
        stage: "rearm",
        evidence: expect.objectContaining({
          driver: "stopped",
          noCause: true,
          exit: null,
        }),
      }),
    );
    expect(readLease(leaseRef(leaf, "7", actor))).toBeNull();
    expect(readTreeLease(treeLeaseRef(leaf, actor))).toBeNull();
    await waitFor("recovered drive wrapper exits", () =>
      recordIds(w).every((id) => exitWritten(w, id)),
    );
  });

  it("notifies an unrecoverable silent driver once and keeps its need on the line", async () => {
    const w = fixture();
    const ledger = stoppedLedger(7, undefined);
    const leaf = scopedStateDir(w.env.DRIVE_PR_STATE_DIR as string, w.repo);
    const started = "2026-10-30T20:00:00.000Z";
    ledger.driver = {
      ...ledger.driver,
      actor: `wt-${worktreePathKey(w.repo)}`,
      clone: cloneId(leaf),
      started,
      state: "running",
    };
    const child = Bun.spawn([process.execPath, "-e", ""], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(
      {
        exitCode: await child.exited,
        stdout: await new Response(child.stdout).text(),
        stderr: await new Response(child.stderr).text(),
      },
      0,
    );
    writeDriverRecord(leaf, "7", {
      worktree: w.repo,
      started,
      pid: child.pid,
      host: hostname(),
    });
    w.setComments(7, [ledgerComment(701, ledger)]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
    w.setWorkspaces([{ branch: "desk", path: join(w.root, "desk") }]);
    w.setConfig(`${CONFIG}dispatch:\n  notices_branch: desk\n`);
    const first = await tick(w);
    expect(first.repos[0]?.actions).toContainEqual(
      expect.objectContaining({
        target: "PR #7",
        stage: "notify",
        cause: "needs-person",
      }),
    );
    expect(first.repos[0]?.notifications).toContainEqual(
      expect.objectContaining({ outcome: "sent" }),
    );
    expect(storedLine(w)?.line.needs).toContainEqual(
      expect.objectContaining({
        target: "PR #7",
        cause: "needs-person",
      }),
    );
    const waiting = await w.dispatch(
      ["ask", "--waiting", "--json"],
      resolve(import.meta.dir, "../../jig.ts"),
    );
    expectSpawnExit(waiting, 0);
    expect(JSON.parse(waiting.stdout).waiting).toContainEqual(
      expect.objectContaining({
        address: "drive@example-org/example-repo#7",
        act: "re-arm",
      }),
    );
    const second = await tick(w);
    expect(second.repos[0]?.notifications).not.toContainEqual(
      expect.objectContaining({ outcome: "sent" }),
    );
  });

  it("records a need that appears and leaves while the notify stage is off, and lists it as settled", async () => {
    const w = fixture();
    const ledger = stoppedLedger(7, undefined);
    const leaf = scopedStateDir(w.env.DRIVE_PR_STATE_DIR as string, w.repo);
    const started = "2026-10-30T20:00:00.000Z";
    ledger.driver = {
      ...ledger.driver,
      actor: `wt-${worktreePathKey(w.repo)}`,
      clone: cloneId(leaf),
      started,
      state: "running",
    };
    const child = Bun.spawn([process.execPath, "-e", ""], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(
      {
        exitCode: await child.exited,
        stdout: await new Response(child.stdout).text(),
        stderr: await new Response(child.stderr).text(),
      },
      0,
    );
    writeDriverRecord(leaf, "7", {
      worktree: w.repo,
      started,
      pid: child.pid,
      host: hostname(),
    });
    w.setComments(7, [ledgerComment(701, ledger)]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm"]);
    await tick(w);
    expect(storedLine(w)?.line.needs).toContainEqual(
      expect.objectContaining({ target: "PR #7", cause: "needs-person" }),
    );
    // The pull request is merged: the need leaves the line.
    w.setPrs("open", []);
    await tick(w);
    const line = storedLine(w)?.line;
    expect(line?.needs.map((n) => n.target)).not.toContain("PR #7");
    expect(line?.settled).toContainEqual(
      expect.objectContaining({
        targets: ["PR #7"],
        cause: "needs-person",
        outcome: "left",
        by: "facts",
      }),
    );
    const asked = await w.dispatch(
      ["ask", "--settled", "--json"],
      resolve(import.meta.dir, "../../jig.ts"),
    );
    expectSpawnExit(asked, 0);
    expect(JSON.parse(asked.stdout).settled).toContainEqual(
      expect.objectContaining({ targets: ["PR #7"], by: "facts" }),
    );
    // One tick's absence leaves the need open in the log; a second closes it.
    expect(needRows(w)).toEqual([
      expect.objectContaining({ event: "need-opened", target: "PR #7" }),
    ]);
    await tick(w);
    const rows = needRows(w);
    expect(rows.map((r) => r.event)).toEqual(["need-opened", "need-closed"]);
    expect(rows[1]).toMatchObject({
      target: "PR #7",
      reason: expect.stringContaining("its facts changed"),
    });
    expect(rows[1]?.at).toBe(
      storedLine(w)?.line.settled?.find((e) => e.targets[0] === "PR #7")?.at,
    );
    // Every row names the release that wrote it.
    expect(rows.every((r) => typeof r.release === "string")).toBe(true);
    expect(storedLine(w)?.receipt.release).toBe(rows[0]?.release);
    // A need that does not return stays closed: no further rows.
    await tick(w);
    expect(needRows(w)).toHaveLength(2);
  });

  it("names the parked drive's workspace without a running session in the JSON line", async () => {
    const w = fixture();
    w.setComments(7, [parkedComment(7)]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
    await tick(w);
    const answer = await w.dispatch(["line", "--json"]);
    expectSpawnExit(answer, 0);
    const parsed = JSON.parse(answer.stdout) as {
      value: { line: LineSnapshot };
    };
    expect(parsed.value.line.sessions).toEqual([]);
    expect(parsed.value.line.needs).toContainEqual(
      expect.objectContaining({
        target: "PR #7",
        cause: "parked",
        workspace: join(w.root, "ws-7"),
      }),
    );
  });

  it("keeps a parked drive when its ledger cannot be read, until the forge shows it closed", async () => {
    const w = fixture();
    w.setComments(7, [parkedComment(7)]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
    await tick(w);
    const need = storedLine(w)?.line.needs.find((n) => n.target === "PR #7");
    expect(need?.cause).toBe("parked");

    w.failCall("/issues/7/comments", "gh: HTTP 422");
    const receipt = await tick(w, 1);
    expect(receipt.repos[0]?.unplaced).toContainEqual(
      expect.objectContaining({ target: "PR #7", readFailed: true }),
    );
    expect(storedLine(w)?.line.needs).toContainEqual(need);
    expect(storedLine(w)?.line.settled ?? []).toEqual([]);

    rmSync(join(w.dir, "forge-fails.json"));
    w.setPrs("open", []);
    await tick(w);
    expect(storedLine(w)?.line.needs).not.toContainEqual(need);
  });

  it("drops a closed drive while keeping an open one when the merged listing fails", async () => {
    const w = fixture();
    w.setConfig(`${CONFIG}dispatch:
  followup_command: /followup
`);
    w.setPrs("open", [openPr(7, HEAD), openPr(8, "feature/8")]);
    w.setComments(7, [parkedComment(7)]);
    w.setComments(8, [parkedComment(8)]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, [
      "rearm",
      "notify",
      "followup",
    ]);
    const parks = () =>
      storedLine(w)
        ?.line.needs.filter((n) => n.cause === "parked")
        .map((n) => n.target);

    await tick(w);
    expect(parks()?.sort()).toEqual(["PR #7", "PR #8"]);

    w.setPrs("open", [openPr(7, HEAD)]);
    writeFileSync(join(w.dir, "prs-merged-fail"), "");
    await tick(w, 1);
    expect(parks()).toEqual(["PR #7"]);
  });

  it("holds what the tick launched, on its account, and the receipt beside it", async () => {
    const w = fixture();
    machineFile(w, [account(w, "a", "a@example.com")], { interval: "10m" });
    const receipt = await tick(w);
    const record = receipt.repos[0]?.launches[0]?.record ?? "";
    expect(receipt.repos[0]?.launches[0]?.outcome).toBe("launched");
    await waitFor("the exit", () => exitWritten(w, record));

    const stored = storedLine(w);
    if (stored === null) throw new Error("the tick did not write its line");
    expect(stored.receipt.runId).toBe(receipt.runId);
    const line = stored.line;
    expect(line.runId).toBe(receipt.runId);
    expect(line.intervalMs).toBe(600_000);
    expect(line.apply).toBe(true);
    expect(line.accounts).toMatchObject([
      { name: "a", vendor: "claude", cap: 2, held: 1, wall: null },
    ]);
    expect(line.lastAccount).toBe("a");
    expect(line.sessions).toMatchObject([
      {
        record,
        account: "a",
        stage: "rearm",
        target: "PR #7",
        pr: 7,
        repo: SLUG,
        launch: "pending",
      },
    ]);
    expect(line.queue).toEqual([]);
    expect(line.repos).toMatchObject([{ slug: SLUG, stages: ["rearm"] }]);
    expect(line.recentTicksMs).toHaveLength(1);
    expect(line.ticks).toMatchObject([
      {
        runId: receipt.runId,
        sweep: true,
        exitStatus: 0,
        busy: [],
        lowBudget: null,
        defects: 0,
        repos: [{ repo: SLUG, defect: null }],
      },
    ]);
    const [entry] = line.ticks ?? [];
    expect(Object.keys(entry?.phasesMs ?? {})).toContain("start");
    expect(Object.keys(entry?.phasesMs ?? {})).toContain("close");
    expect(Object.keys(entry?.repos[0]?.phasesMs ?? {})).toContain("forge");
  });

  it.each([6, 12])(
    "links a pull request's row to all %i closing references and its description's closing line",
    async (size) => {
      const w = fixture();
      w.setPrs("open", [
        {
          ...openPr(7, HEAD),
          body: "Fixes #4\n\nFollows #5.",
          closingIssuesReferences: {
            pageInfo: { hasNextPage: false },
            nodes: [
              ...Array.from({ length: size }, (_, index) => ({
                number: 10 + index,
                repository: { nameWithOwner: SLUG },
              })),
              { number: 9, repository: { nameWithOwner: "example-org/other" } },
            ],
          },
        },
      ]);
      machineFile(w, [account(w, "a", "a@example.com")]);
      const receipt = await tick(w);
      await waitFor("the exit", () =>
        exitWritten(w, receipt.repos[0]?.launches[0]?.record ?? ""),
      );
      const line = storedLine(w)?.line;
      expect(line?.repos[0]?.tracker).toEqual({
        adapter: "github",
        repository: SLUG,
      });
      expect(line?.sessions[0]?.target).toBe("PR #7");
      expect(line?.sessions[0]?.links?.items.map((i) => i.key)).toEqual([
        "#4",
        ...Array.from({ length: size }, (_, index) => `#${10 + index}`),
      ]);
      expect(line?.sessions[0]?.links?.prs).toEqual([]);
    },
  );

  it("is left as it was by a tick for one repository out of the machine file's, which only adds itself to the recent ticks", async () => {
    const w = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const first = await tick(w);
    expect(storedLine(w)?.line.runId).toBe(first.runId);
    // The forge knows no such repository, so the tick refuses it and ends 1.
    const r = await w.dispatch(["--repo", join(w.root, "another"), "--json"]);
    expectSpawnExit(r, 1);
    const second = JSON.parse(r.stdout) as TickReceipt;
    expect(second.runId).not.toBe(first.runId);
    expect(second.lineFailed).toBeUndefined();
    const stored = storedLine(w);
    expect(stored?.line.runId).toBe(first.runId);
    expect(stored?.receipt.runId).toBe(first.runId);
    expect(stored?.line.recentTicksMs).toHaveLength(1);
    expect(
      stored?.line.ticks?.map((t) => ({ runId: t.runId, sweep: t.sweep })),
    ).toEqual([
      { runId: first.runId, sweep: true },
      { runId: second.runId, sweep: false },
    ]);
  });

  /** A fixture whose machine file lists a second repository, one the forge does not know, so each tick that reads it refuses it and ends 1. */
  function twoRepositories(): { w: World; other: string } {
    const w = fixture();
    const other = join(w.root, "another");
    machineFile(w, [account(w, "a", "a@example.com")]);
    const file = join(w.home, ".jig", "dispatch.yaml");
    const machine = load(readFileSync(file, "utf8")) as {
      repositories: Array<Record<string, unknown>>;
    };
    machine.repositories.push({ path: other, stages: ["rearm"] });
    writeFileSync(file, dump(machine));
    return { w, other };
  }

  it("replaces a busy repository's neighbour's part on a timer's tick and keeps the busy one's, marked with the tick that last read it", async () => {
    const { w, other } = twoRepositories();
    const first = await tick(w, 1);
    expect(storedLine(w)?.line.runId).toBe(first.runId);
    const held = takeObserveLock(w.repo, dispatchState(w));
    if ("heldBy" in held) throw new Error(`the lock is held: ${held.heldBy}`);
    let second: TickReceipt;
    try {
      // The sweep waits for no repository: the one held stays busy.
      second = await tick(w, 1, { JIG_DISPATCH_OBSERVE_WAIT_MS: "0" });
    } finally {
      held.release();
    }
    expect(second.busy?.map((b) => b.path)).toEqual([w.repo]);
    const stored = storedLine(w);
    expect(stored?.line.runId).toBe(second.runId);
    expect(stored?.receipt.runId).toBe(second.runId);
    expect(
      stored?.line.repos.map((repo) => [repo.path, repo.runId, repo.readAt]),
    ).toEqual([
      [w.repo, first.runId, first.startedAt],
      // The repository no tick identified has no reading to name.
      [other, undefined, undefined],
    ]);
    expect(
      stored?.line.ticks?.map((t) => ({ runId: t.runId, busy: t.busy })),
    ).toEqual([
      { runId: first.runId, busy: [] },
      { runId: second.runId, busy: [w.repo] },
    ]);
  });

  it("reads, in the same tick, a repository another tick held when the timer's sweep began, once that tick gives it up", async () => {
    const { w, other } = twoRepositories();
    const first = await tick(w, 1);
    // A woken tick for the repository, holding its observe lock.
    const held = takeObserveLock(w.repo, dispatchState(w));
    if ("heldBy" in held) throw new Error(`the lock is held: ${held.heldBy}`);
    let released = false;
    try {
      const sweep = w.dispatch(["--apply", "--json"], undefined, {
        JIG_DISPATCH_OBSERVE_WAIT_MS: "30000",
      });
      // The sweep is observing: it holds the other repository's observe lock while it waits for this one.
      await waitFor("the sweep to observe", () =>
        existsSync(observeLock(w, other)),
      );
      held.release();
      released = true;
      const r = await sweep;
      expectSpawnExit(r, 1);
      const second = JSON.parse(r.stdout) as TickReceipt;
      expect(second.busy).toBeUndefined();
      expect(second.repos.map((repo) => repo.path)).toEqual([w.repo, other]);
      const stored = storedLine(w);
      expect(stored?.line.repos.map((repo) => [repo.path, repo.runId])).toEqual(
        [
          [w.repo, second.runId],
          [other, undefined],
        ],
      );
      expect(stored?.line.ticks?.map((t) => t.busy)).toEqual([[], []]);
      expect(first.runId).not.toBe(second.runId);
    } finally {
      if (!released) held.release();
    }
  }, 60_000);

  it("plans from the forge as it is once a contended repository lock is released, not from the read before the wait", async () => {
    const w = fixture();
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
    // Another checkout of the repository holds its lock while this tick opens it.
    const held = takeRepositoryLock(SLUG, dispatchState(w));
    if ("heldBy" in held) throw new Error(`the lock is held: ${held.heldBy}`);
    let released = false;
    try {
      const sweep = w.dispatch(["--apply", "--json"], undefined, {
        JIG_DISPATCH_OBSERVE_WAIT_MS: "30000",
      });
      // The tick opened the repository and holds its answer: the fake wrote this line after building that answer, so the changes below reach only a later read.
      await waitFor("the tick to read the repository", () =>
        existsSync(join(w.dir, "repository-answered.log")),
      );
      // The holder acted: the repository's configuration changed, pull request #7's ledger (already in the first read) moved on to a stop nothing re-arms, and a second parked pull request appeared.
      w.setConfig(CONFIG.replace(SLUG, "example-org/moved-tracker"));
      w.setPrs("open", [openPr(7, HEAD), openPr(8, "feature/8-parked")]);
      w.setComments(7, [ledgerComment(701, stoppedLedger(7, 8))]);
      w.setComments(8, [ledgerComment(801, stoppedLedger(8, 16))]);
      // The tick polls for the lock every quarter of a second and leaves no trace of a refused attempt: once it has had four polls' time since its read, an attempt was refused. A stall that long fails the test, never passes it.
      const answeredAt = Date.now();
      await waitFor(
        "the tick to have waited for the lock",
        () => Date.now() - answeredAt >= 1000,
      );
      held.release();
      released = true;
      expectSpawnExit(await sweep, 0);
      const answer = await w.dispatch(["line", "--json"]);
      expectSpawnExit(answer, 0);
      const parsed = JSON.parse(answer.stdout) as {
        value: { line: LineSnapshot };
      };
      expect(parsed.value.line.repos[0]?.tracker).toEqual({
        adapter: "github",
        repository: "example-org/moved-tracker",
      });
      // The new pull request is queued from the new read, and #7, quota-parked in the first read, no longer is.
      expect(parsed.value.line.queue.map((row) => row.target)).toEqual([
        "PR #8",
      ]);
    } finally {
      if (!released) held.release();
    }
  }, 60_000);

  it("moves the line's machine part on a timer's tick that finds its only repository held", async () => {
    const w = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const first = await tick(w);
    const held = takeObserveLock(w.repo, dispatchState(w));
    if ("heldBy" in held) throw new Error(`the lock is held: ${held.heldBy}`);
    try {
      await w.dispatch(["--json"]);
    } finally {
      held.release();
    }
    const stored = storedLine(w);
    expect(stored?.line.runId).not.toBe(first.runId);
    expect(stored?.line.repos.map((repo) => repo.runId)).toEqual([first.runId]);
    expect(stored?.line.ticks?.map((t) => t.busy)).toEqual([[], [w.repo]]);
  });

  it("replaces the part of the repository a wake-up read and leaves the machine's part to the timer's ticks", async () => {
    const { w, other } = twoRepositories();
    const first = await tick(w, 1);
    const r = await w.dispatch(["--repo", w.repo, "--json"]);
    expectSpawnExit(r, 0);
    const second = JSON.parse(r.stdout) as TickReceipt;
    const stored = storedLine(w);
    expect(stored?.line.runId).toBe(first.runId);
    expect(stored?.receipt.runId).toBe(first.runId);
    expect(
      stored?.line.repos.map((repo) => [repo.path, repo.runId, repo.readAt]),
    ).toEqual([
      [w.repo, second.runId, second.startedAt],
      // The repository no tick has read has no reading to name.
      [other, undefined, undefined],
    ]);
    expect(
      stored?.line.ticks?.map((t) => ({ runId: t.runId, sweep: t.sweep })),
    ).toEqual([
      { runId: first.runId, sweep: true },
      { runId: second.runId, sweep: false },
    ]);
  });

  it("reports a failed history read instead of silently skipping a partial tick", async () => {
    const w = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    await tick(w);
    const db = database(w);
    db.run("UPDATE tick_line SET line = 'invalid JSON' WHERE id = 1");
    db.close();
    const r = await w.dispatch(["--repo", join(w.root, "another"), "--json"]);
    expectSpawnExit(r, 1);
    const receipt = JSON.parse(r.stdout) as TickReceipt;
    expect(receipt.lineFailed).toContain("not JSON");
  });

  it("not written, leaves the launches standing and says so on the receipt, with exit 1", async () => {
    const w = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const first = await tick(w);
    const record = first.repos[0]?.launches[0]?.record ?? "";
    await waitFor("the first launch's exit before changing its database", () =>
      exitWritten(w, record),
    );
    const db = database(w);
    db.run("DROP TABLE tick_line");
    db.close();
    // The drive of the first tick has ended and its wall is written: a new
    // pull request is what this tick launches.
    w.setPrs("open", [openPr(7, HEAD), openPr(8, "feature/8-parked")]);
    w.setComments(8, [ledgerComment(801, stoppedLedger(8, 16))]);
    const receipt = await tick(w, 1);
    expect(receipt.lineFailed).toContain(
      "the dashboard's line was not written",
    );
    expect(receipt.exitStatus).toBe(1);
    expect(receipt.completed).toBe(true);
    const launch = receipt.repos[0]?.launches[0];
    expect(launch?.outcome).toBe("launched");
    expect(recordIds(w)).toContain(launch?.record ?? "");
  });
});
