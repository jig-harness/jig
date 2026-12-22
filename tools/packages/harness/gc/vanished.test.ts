/** Resources and entries deleted by their owner while a run reads them. */
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureScratchProof } from "../../../../packages/harness/src/gc/kinds/fixture-scratch.ts";
import {
  scratchKind,
  scratchProof,
} from "../../../../packages/harness/src/gc/kinds/scratch.ts";
import { worktreeActivity } from "../../../../packages/harness/src/gc/kinds/worktree-git.ts";
import { whileOnDisk } from "../../../../packages/harness/src/gc/kinds/worktree-owned-proof.ts";
import { worktreesKind } from "../../../../packages/harness/src/gc/kinds/worktrees.ts";
import { readReceipt } from "../../../../packages/harness/src/gc/receipts.ts";
import { SCRATCH_OWNER_FILE } from "../../../../packages/harness/src/shared/scratch-owner.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { runCollection } from "../../../../packages/harness/src/gc/runner.ts";
import type {
  CollectionKind,
  Proof,
} from "../../../../packages/harness/src/gc/types.ts";
import { setupWorktreeFixture } from "./worktree-fixture.ts";

const base = () => realpathSync.native(mkdtempSync(join(tmpdir(), "gc-gone-")));
/** A report run in which `change` happens after the kind's inventory and before its first proof. */
async function report(kind: CollectionKind, change: () => void) {
  const inventory = kind.inventory;
  kind.inventory = async () => {
    const listed = await inventory();
    change();
    return listed;
  };
  return runCollection([kind], { collect: false, receiptRoot: base() });
}
function scratch(dir: string): CollectionKind {
  return scratchKind(
    dir,
    [join(dir, "scope-")],
    "fixture",
    7,
    join(dir, "registrations"),
  );
}
/** Runs `body` with `change` made at its `nth` reading of the clock: a walk reads it once per entry, before the entry. */
function atReading<T>(nth: number, change: () => void, body: () => T): T {
  const instant = Temporal.Now.instant;
  let readings = 0;
  const clock = spyOn(Temporal.Now, "instant").mockImplementation(() => {
    if (++readings === nth) change();
    return instant();
  });
  try {
    return body();
  } finally {
    clock.mockRestore();
  }
}

test("a scratch root deleted after the inventory is gone, and the run exits 0", async () => {
  const dir = base();
  const root = join(dir, "scope-a");
  mkdirSync(root);
  const { receipt, path } = await report(scratch(dir), () =>
    rmSync(root, { recursive: true }),
  );
  expect(receipt.exitStatus).toBe(0);
  expect(receipt.resources).toMatchObject([
    {
      resource: root,
      outcome: "gone",
      reason: "scratch root no longer exists",
    },
  ]);
  expect(readReceipt(path)).toMatchObject({ ok: true });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a scratch root that exists but cannot be read is unverified, and the run exits 1",
  async () => {
    const dir = base();
    const root = join(dir, "scope-a");
    mkdirSync(root);
    try {
      const { receipt } = await report(scratch(dir), () =>
        chmodSync(root, 0o000),
      );
      expect(receipt.exitStatus).toBe(1);
      expect(receipt.resources).toMatchObject([
        { resource: root, outcome: "unverified" },
      ]);
      expect(receipt.resources[0]?.reason).toContain("EACCES");
    } finally {
      chmodSync(root, 0o700);
    }
  },
);

const old = new Date("2020-01-01T00:00:00Z");
/** Each walk over `root`, and what it makes of a deleted child: activity now, not the old times left. */
const walks: [string, (root: string, now: number) => unknown, unknown][] = [
  [
    "scratch proof",
    (root, now) => scratchProof(root, [], 7, now, Number.MAX_SAFE_INTEGER),
    {
      ok: true,
      value: { state: "live", reason: "scratch idle guard has not elapsed" },
    },
  ],
  [
    "worktree idle guard",
    (root) => {
      const activity = worktreeActivity(root, root, Number.MAX_SAFE_INTEGER);
      return activity.ok
        ? { ok: true, recent: activity.value.idleMs < 3_600_000 }
        : activity;
    },
    { ok: true, recent: true },
  ],
];
test.each(walks)(
  "a child deleted during the %s's walk is skipped, and counts as activity now",
  (_name, walk, expected) => {
    const root = base();
    const child = join(root, "child");
    mkdirSync(child);
    writeFileSync(join(child, "file"), "");
    // An exited owner, so only the idle guard can keep the scope.
    const owner = join(root, SCRATCH_OWNER_FILE);
    writeFileSync(
      owner,
      JSON.stringify({
        version: 1,
        pid: 2_147_483_647,
        start: "Mon Jan  1 00:00:00 2018",
        createdAt: old.toISOString(),
      }),
    );
    for (const path of [join(child, "file"), child, owner, root])
      utimesSync(path, old, old);
    const now = currentMs();
    // The first reading enters the root; the second precedes its first entry's.
    const walked = atReading(
      2,
      () => rmSync(child, { recursive: true }),
      () => walk(root, now),
    );
    expect(existsSync(child)).toBe(false);
    expect(walked).toMatchObject(expected as object);
  },
);

test("a scratch root deleted during its walk is gone", () => {
  const root = base();
  writeFileSync(join(root, "file"), "");
  const proof = atReading(
    2,
    () => rmSync(root, { recursive: true }),
    () => scratchProof(root, [], 7, 0, Number.MAX_SAFE_INTEGER),
  );
  expect(proof).toMatchObject({ ok: true, value: { state: "gone" } });
});

test("a child deleted during a registered scope's walk leaves its idle guard running", async () => {
  const root = base();
  const child = join(root, "child");
  mkdirSync(child);
  utimesSync(child, old, old);
  utimesSync(root, old, old);
  // The first two readings set the deadline and enter the root.
  const proof = await atReading(
    3,
    () => rmSync(child, { recursive: true }),
    () => fixtureScratchProof(root, [], 7),
  );
  expect(proof).toEqual({
    state: "live",
    reason: "scratch idle guard has not elapsed",
  });
});

test("a worktree deleted after the inventory is gone, and the run exits 0", async () => {
  const root = base();
  const f = setupWorktreeFixture(root);
  f.command(["git", "commit", "--allow-empty", "-m", "base"]);
  const roots = join(root, "worktrees");
  const tree = join(roots, "topic");
  f.command(["git", "worktree", "add", "-b", "topic", tree]);
  const kind = worktreesKind(f.repo, [roots], "fixture", 7, {
    remote: "origin",
    base: "main",
  });
  const { receipt } = await report(kind, () =>
    rmSync(tree, { recursive: true }),
  );
  expect(receipt.exitStatus).toBe(0);
  expect(receipt.resources).toMatchObject([
    {
      resource: tree,
      outcome: "gone",
      reason: "worktree root no longer exists",
    },
  ]);
});

test("a worktree deleted during its proof is gone, and any other error the proof throws is kept", async () => {
  const unread: Proof = { state: "unverified", reason: "git failed" };
  const missing = async (): Promise<Proof> => {
    throw Object.assign(new Error("no such file"), { code: "ENOENT" });
  };
  const failing = async (): Promise<Proof> => {
    throw new Error("unreadable");
  };
  const deleting = (tree: string, answer: () => Promise<Proof>) =>
    whileOnDisk(
      () => null,
      async () => {
        rmSync(tree, { recursive: true });
        return answer();
      },
    );
  for (const answer of [async () => unread, missing]) {
    const tree = base();
    expect(await deleting(tree, answer)({ id: tree })).toMatchObject({
      state: "gone",
    });
  }
  const tree = base();
  await expect(deleting(tree, failing)({ id: tree })).rejects.toThrow(
    "unreadable",
  );
  await expect(
    whileOnDisk(() => null, missing)({ id: base() }),
  ).rejects.toThrow("no such file");
});
