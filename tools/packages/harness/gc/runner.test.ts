import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../../../plugin/shared/outcome.ts";
import {
  lastRunCheck,
  lastRunOf,
} from "../../../../packages/harness/src/gc/last-run.ts";
import { runCollection } from "../../../../packages/harness/src/gc/runner.ts";
import type {
  CollectionKind,
  Proof,
} from "../../../../packages/harness/src/gc/types.ts";

function fixture(
  proofs: Proof[],
  drop: () => void = () => {
    /* Report fixtures have no removal. */
  },
) {
  let index = 0;
  const kind: CollectionKind = {
    name: "scratch",
    repository: "/fixture",
    declaration: "fixture base",
    inventory: async () => ok([{ id: "one", bytes: 42 }]),
    prove: async () => proofs[Math.min(index++, proofs.length - 1)] as Proof,
    collect: async () => {
      drop();
      return { outcome: "collected", reason: "removed" };
    },
    describe: (resource) => resource.id,
    exclusive: async (body) => body(),
  };
  return kind;
}
const dead: Proof = { state: "dead", reason: "owner exited" };

test("report writes a receipt and never collects", async () => {
  let drops = 0;
  const root = mkdtempSync(join(tmpdir(), "gc-receipt-"));
  const { receipt, path } = await runCollection(
    [fixture([dead], () => drops++)],
    { collect: false, receiptRoot: root },
  );
  expect(drops).toBe(0);
  expect(receipt.resources[0]?.outcome).toBe("would-collect");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(receipt);
});

test("a revived resource vetoes collection at the drop", async () => {
  let drops = 0;
  const root = mkdtempSync(join(tmpdir(), "gc-receipt-"));
  const { receipt } = await runCollection(
    [
      fixture(
        [dead, { state: "live", reason: "owner resumed" }],
        () => drops++,
      ),
    ],
    { collect: true, receiptRoot: root },
  );
  expect(drops).toBe(0);
  expect(receipt.resources[0]).toMatchObject({
    outcome: "refused",
    reason: "owner resumed",
  });
});

test("collection follows a fresh proof and records size and lifecycle evidence", async () => {
  let drops = 0;
  const { receipt } = await runCollection([fixture([dead], () => drops++)], {
    collect: true,
    receiptRoot: mkdtempSync(join(tmpdir(), "gc-receipt-")),
  });
  expect(drops).toBe(1);
  expect(receipt.resources[0]).toMatchObject({
    outcome: "collected",
    proof: "owner exited",
    bytes: 42,
  });
});

test("inventory and partial collection failures exit 1 and keep a receipt", async () => {
  const first = fixture([dead], () => {
    throw new Error("permission denied");
  });
  const second = fixture([dead]);
  second.inventory = async () => {
    throw new Error("cannot enumerate");
  };
  const { receipt, path } = await runCollection([first, second], {
    collect: true,
    receiptRoot: mkdtempSync(join(tmpdir(), "gc-receipt-")),
  });
  expect(receipt.exitStatus).toBe(1);
  expect(receipt.resources.map((r) => r.outcome)).toEqual([
    "failed",
    "unverified",
  ]);
  expect(lastRunCheck("gc", lastRunOf([path])).detail).toContain(
    "permission denied",
  );
  const inventory = await runCollection([second], {
    collect: true,
    receiptRoot: mkdtempSync(join(tmpdir(), "gc-receipt-")),
  });
  expect(lastRunCheck("gc", lastRunOf([inventory.path])).detail).toContain(
    "cannot enumerate",
  );
});

test("unreadable proof preserves the resource, finishes the kind and ends the run nonzero", async () => {
  const kind = fixture([dead]);
  kind.prove = async () => {
    throw new Error("unreadable identity");
  };
  const { receipt } = await runCollection([kind], {
    collect: true,
    receiptRoot: mkdtempSync(join(tmpdir(), "gc-receipt-")),
  });
  expect(receipt.exitStatus).toBe(1);
  expect(receipt.resources[0]?.outcome).toBe("unverified");
  expect(receipt.failure?.reason).toContain("unreadable identity");
});

test("a final proof that throws after a dead first proof ends the run nonzero", async () => {
  const kind = fixture([dead]);
  let calls = 0;
  kind.prove = async () => {
    if (calls++ === 0) return dead;
    throw new Error("unreadable on the locked proof");
  };
  const { receipt } = await runCollection([kind], {
    collect: true,
    receiptRoot: mkdtempSync(join(tmpdir(), "gc-receipt-")),
  });
  expect(receipt.exitStatus).toBe(1);
  expect(receipt.resources[0]?.outcome).toBe("unverified");
  expect(receipt.failure?.reason).toContain("unreadable on the locked proof");
});

test("a final proof that reports a failing run ends the run nonzero", async () => {
  const kind = fixture([dead]);
  let calls = 0;
  kind.prove = async () =>
    calls++ === 0
      ? dead
      : { state: "unverified", reason: "late", failing: true };
  const { receipt } = await runCollection([kind], {
    collect: true,
    receiptRoot: mkdtempSync(join(tmpdir(), "gc-receipt-")),
  });
  expect(receipt.exitStatus).toBe(1);
  expect(receipt.failure?.reason).toContain("late");
});

test("collection intent and proof exist on disk before removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "gc-intent-"));
  const kind = fixture([dead], () => {
    const day = readdirSync(root)[0] as string;
    const filename = readdirSync(join(root, day)).find((name) =>
      name.endsWith(".json"),
    ) as string;
    const pending = JSON.parse(readFileSync(join(root, day, filename), "utf8"));
    expect(pending.completed).toBe(false);
    expect(pending.resources[0]).toMatchObject({
      proof: "owner exited",
      outcome: "unverified",
      reason: "collection started; completion not yet recorded",
    });
  });
  const { receipt } = await runCollection([kind], {
    collect: true,
    receiptRoot: root,
  });
  expect(receipt.completed).toBe(true);
  // The checks above run inside collect, where a failure becomes an outcome.
  expect(receipt.resources[0]?.outcome).toBe("collected");
});

test("a throw after the run started leaves its receipt, incomplete, rather than none", async () => {
  const root = mkdtempSync(join(tmpdir(), "gc-throw-"));
  const kind = fixture([dead]);
  kind.describe = () => {
    throw new Error("defective description");
  };
  await expect(
    runCollection([kind], { collect: false, receiptRoot: root }),
  ).rejects.toThrow("defective description");
  const day = readdirSync(root)[0] as string;
  const [name] = readdirSync(join(root, day));
  const receipt = JSON.parse(
    readFileSync(join(root, day, name as string), "utf8"),
  );
  // The last-run check reads this run, not an older successful one.
  expect(receipt).toMatchObject({ completed: false, exitStatus: 0 });
  expect(receipt.resources).toEqual([]);
});

test("a receipt failure prevents every collection action", async () => {
  const root = mkdtempSync(join(tmpdir(), "gc-no-receipt-"));
  const file = join(root, "not-a-directory");
  writeFileSync(file, "occupied");
  let drops = 0;
  await expect(
    runCollection([fixture([dead], () => drops++)], {
      collect: true,
      receiptRoot: file,
    }),
  ).rejects.toThrow();
  expect(drops).toBe(0);
});

test("a kept resource is tidied under the lock, including one whose proof changed at the lock, and its intent is persisted first", async () => {
  for (const proofs of [
    [{ state: "finding", reason: "kept for content" }] as Proof[],
    [dead, { state: "finding", reason: "kept at the lock" }] as Proof[],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "gc-receipt-"));
    const seen: unknown[] = [];
    let locked = false;
    const kind: CollectionKind = {
      ...fixture(proofs),
      exclusive: async (body) => {
        locked = true;
        try {
          return await body();
        } finally {
          locked = false;
        }
      },
      tidy: async () => {
        expect(locked).toBe(true);
        const [file] = readdirSync(root, { recursive: true }).filter((name) =>
          String(name).endsWith(".json"),
        );
        seen.push(
          JSON.parse(readFileSync(join(root, String(file)), "utf8"))
            .resources[0].details,
        );
        return { details: { pruned: { outcome: "pruned" } } };
      },
      summary: () => ({ worktrees: 1 }),
    };
    const { receipt } = await runCollection([kind], {
      collect: true,
      receiptRoot: root,
    });
    expect(seen).toEqual([{ tidy: "started; completion not yet recorded" }]);
    expect(receipt.resources[0]).toMatchObject({
      outcome: "finding",
      details: { pruned: { outcome: "pruned" } },
    });
    expect(receipt.resources[0]?.details).not.toHaveProperty("tidy");
    expect(receipt.kinds[0]).toMatchObject({ space: { worktrees: 1 } });
  }
});

test("a report run never tidies", async () => {
  let tidied = 0;
  const root = mkdtempSync(join(tmpdir(), "gc-receipt-"));
  await runCollection(
    [
      {
        ...fixture([{ state: "finding", reason: "kept" }]),
        tidy: async () => {
          tidied++;
          return null;
        },
      },
    ],
    { collect: false, receiptRoot: root },
  );
  expect(tidied).toBe(0);
});
