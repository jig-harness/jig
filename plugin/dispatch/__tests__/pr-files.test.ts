import { expect, it } from "bun:test";
import { failed, ok } from "../../shared/outcome.ts";
import { failedBy, outboundFailure } from "../../shared/outbound/failure.ts";
import type { ListedPr } from "../lib/forge.ts";
import type { pickupReads } from "../lib/pickup-reads.ts";
import { observePrFiles } from "../lib/sources/pr-files.ts";

function cache(): typeof pickupReads {
  const entries = new Map<string, unknown>();
  return {
    get: <T>(key: string) => (entries.get(key) ?? null) as T | null,
    set: (key, value) => void entries.set(key, value),
    read: <T>(key: string) => (entries.get(key) ?? null) as T | null,
    keep: (key, value) => void entries.set(key, value),
    prune: (prefix, liveKeys) => {
      for (const key of entries.keys())
        if (key.startsWith(prefix) && !liveKeys.includes(key))
          entries.delete(key);
    },
  };
}

const pr = (number: number): ListedPr => ({
  number,
  url: "",
  title: "",
  headRefName: `branch-${number}`,
  headRefOid: "head",
  baseRefName: "main",
  baseRefOid: "snapshot",
  baseTipOid: "tip",
});

it("advances past failed reads and treats the fresh-read cap as a deferral", async () => {
  const store = cache();
  const open = Array.from({ length: 9 }, (_, index) => pr(index + 1));
  const calls: number[] = [];
  const read = async (_slug: string, number: number) => {
    calls.push(number);
    return failed("unreadable", "the forge did not answer");
  };
  const first = await observePrFiles(
    "owner/repo",
    open,
    100,
    null,
    undefined,
    store,
    read,
  );
  expect(calls).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(first.evidence.at(-1)).toMatchObject({ pr: 9, status: "unread" });
  expect(await first.files(9)).toMatchObject({
    ok: false,
    failure: { code: "deferred" },
  });
  calls.length = 0;
  await observePrFiles("owner/repo", open, 200, null, undefined, store, read);
  expect(calls[0]).toBe(9);
});

it("preserves aged files and failure class while withholding them from serialization", async () => {
  const store = cache();
  await observePrFiles(
    "owner/repo",
    [pr(1)],
    100,
    null,
    undefined,
    store,
    async () => ok(["old-path"]),
  );
  const open = [{ ...pr(1), baseTipOid: "new-tip" }, pr(2)];
  const refusal = failedBy(
    "unreadable",
    outboundFailure("unreachable", "offline"),
    "offline",
  );
  const read = await observePrFiles(
    "owner/repo",
    open,
    200,
    null,
    undefined,
    store,
    async () => refusal,
  );
  expect(read.evidence).toEqual([
    {
      pr: 1,
      status: "aged",
      files: ["old-path"],
      readAt: "1970-01-01T00:00:00.100Z",
      ageMs: 100,
      reason: "offline",
      failure: { class: "unreachable" },
    },
    {
      pr: 2,
      status: "unread",
      reason: "offline",
      failure: { class: "unreachable" },
    },
  ]);
  expect(await read.files(1)).toEqual(refusal);

  const retried = await observePrFiles(
    "owner/repo",
    open,
    300,
    null,
    undefined,
    store,
    async () => ok(["new-path"]),
  );
  expect(await retried.files(1)).toEqual(ok(["new-path"]));
  expect(retried.evidence.map(({ status }) => status)).toEqual([
    "fresh",
    "fresh",
  ]);
});

it("reuses matching comparisons when the optional read budget is low", async () => {
  const store = cache();
  await observePrFiles(
    "owner/repo",
    [pr(1)],
    100,
    null,
    undefined,
    store,
    async () => ok(["path"]),
  );
  let calls = 0;
  const observed = await observePrFiles(
    "owner/repo",
    [pr(1), pr(2)],
    200,
    "low budget",
    undefined,
    store,
    async () => {
      calls++;
      return ok([]);
    },
  );
  expect(calls).toBe(0);
  expect(observed.evidence.map(({ status }) => status)).toEqual([
    "cached",
    "unread",
  ]);
});

it("does not read fallback base tips when the forge budget skips optional work", async () => {
  const store = cache();
  const { baseTipOid: _missing, ...fallback } = pr(1);
  let witnesses = 0;
  await observePrFiles(
    "owner/repo",
    [fallback],
    100,
    "low budget",
    undefined,
    store,
    async () => ok(["path"]),
    async () => {
      witnesses++;
      return ok("tip");
    },
  );
  expect(witnesses).toBe(0);
});

it("adds one live base-tip witness for fallback listings before reusing them", async () => {
  const store = cache();
  const { baseTipOid: _missing, ...fallback } = pr(1);
  const open = [fallback];
  let witnesses = 0;
  const head = async () => {
    witnesses++;
    return ok("tip");
  };
  await observePrFiles(
    "owner/repo",
    open,
    100,
    null,
    undefined,
    store,
    async () => ok(["before"]),
    head,
  );
  const after = await observePrFiles(
    "owner/repo",
    open,
    200,
    null,
    undefined,
    store,
    async () => ok(["after"]),
    head,
  );
  expect(witnesses).toBe(2);
  expect(after.evidence[0]).toMatchObject({
    pr: 1,
    status: "cached",
    files: ["before"],
  });
  expect(await after.files(1)).toEqual(ok(["before"]));
});

it("settles a fallback population larger than the fresh file-read cap", async () => {
  const store = cache();
  const open = Array.from({ length: 9 }, (_, index) => {
    const { baseTipOid: _missing, ...fallback } = pr(index + 1);
    return fallback;
  });
  let witnesses = 0;
  const head = async () => {
    witnesses++;
    return ok("tip");
  };
  await observePrFiles(
    "owner/repo",
    open,
    100,
    null,
    undefined,
    store,
    async (_slug, number) => ok([`path-${number}`]),
    head,
  );
  const after = await observePrFiles(
    "owner/repo",
    open,
    200,
    null,
    undefined,
    store,
    async (_slug, number) => ok([`path-${number}`]),
    head,
  );
  expect(witnesses).toBe(2);
  expect(after.evidence.map(({ status }) => status)).toEqual([
    "cached",
    "cached",
    "cached",
    "cached",
    "cached",
    "cached",
    "cached",
    "cached",
    "fresh",
  ]);
  for (const { pr: number } of after.evidence)
    expect(await after.files(number)).toEqual(ok([`path-${number}`]));
});

it("rotates fallback witnesses across distinct base branches", async () => {
  const store = cache();
  const open = Array.from({ length: 9 }, (_, index) => {
    const { baseTipOid: _missing, ...fallback } = pr(index + 1);
    return { ...fallback, baseRefName: `base-${index + 1}` };
  });
  const witnesses: string[] = [];
  const head = async (_slug: string, branch: string, timeout?: number) => {
    expect(timeout).toBeUndefined();
    witnesses.push(branch);
    return ok("tip");
  };
  await observePrFiles(
    "owner/repo",
    open,
    100,
    null,
    undefined,
    store,
    async (_slug, number) => ok([`path-${number}`]),
    head,
  );
  await observePrFiles(
    "owner/repo",
    open,
    200,
    null,
    undefined,
    store,
    async (_slug, number) => ok([`path-${number}`]),
    head,
  );
  expect(new Set(witnesses)).toEqual(
    new Set(open.map(({ baseRefName }) => baseRefName)),
  );
});

it("settles a bounded distinct-branch fallback population across ticks", async () => {
  const store = cache();
  const open = Array.from({ length: 17 }, (_, index) => {
    const { baseTipOid: _missing, ...fallback } = pr(index + 1);
    return { ...fallback, baseRefName: `base-${index + 1}` };
  });
  const head = async () => ok("tip");
  const read = async (_slug: string, number: number) => ok([`path-${number}`]);

  await observePrFiles(
    "owner/repo",
    open,
    100,
    null,
    undefined,
    store,
    read,
    head,
  );
  await observePrFiles(
    "owner/repo",
    open,
    200,
    null,
    undefined,
    store,
    read,
    head,
  );
  const settled = await observePrFiles(
    "owner/repo",
    open,
    300,
    null,
    undefined,
    store,
    read,
    head,
  );

  expect(
    settled.evidence.every(
      ({ status }) => status === "fresh" || status === "cached",
    ),
  ).toBe(true);
  for (const { number } of open)
    expect(await settled.files(number)).toEqual(ok([`path-${number}`]));
});

it("treats malformed persisted cache entries as a fresh read", async () => {
  const store = cache();
  store.set("forge:pr-files:owner/repo:1", {
    attemptedAtMs: "never",
    snapshot: { comparison: "old", files: [], readAtMs: "also never" },
  });
  const observed = await observePrFiles(
    "owner/repo",
    [pr(1)],
    100,
    null,
    undefined,
    store,
    async () => ok(["fresh"]),
  );
  expect(observed.evidence[0]).toMatchObject({
    status: "fresh",
    files: ["fresh"],
  });
});

it("treats out-of-range persisted timestamps as a fresh read", async () => {
  const store = cache();
  store.set("forge:pr-files:owner/repo:1", {
    attemptedAtMs: 100,
    snapshot: {
      comparison: JSON.stringify(["head", "main", "snapshot", "tip"]),
      files: [],
      readAtMs: 1e100,
    },
  });
  const observed = await observePrFiles(
    "owner/repo",
    [pr(1)],
    100,
    null,
    undefined,
    store,
    async () => ok(["fresh"]),
  );
  expect(observed.evidence[0]).toMatchObject({
    status: "fresh",
    files: ["fresh"],
  });
});

it("serves every pull request the hub's copy lists whole, past the fresh-read cap and the budget's skip, sending the forge nothing", async () => {
  const open = Array.from({ length: 20 }, (_, index) => ({
    ...pr(index + 1),
    baseRefOid: "tip",
  }));
  const held = new Map(open.map((p) => [p.number, [`src/${p.number}.ts`]]));
  const forge: string[] = [];
  const read = async (_slug: string, number: number) => {
    forge.push(`files ${number}`);
    return failed("unreadable", "the forge was asked");
  };
  const head = async (_slug: string, branch: string) => {
    forge.push(`tip ${branch}`);
    return failed("unreadable", "the forge was asked");
  };
  for (const skipped of [null, "the forge's budget is low"]) {
    const observed = await observePrFiles(
      "owner/repo",
      open,
      100,
      skipped,
      undefined,
      cache(),
      read,
      head,
      held,
    );
    expect(observed.evidence.map((e) => [e.pr, e.status])).toEqual(
      open.map((p) => [p.number, "fresh"]),
    );
    expect(await observed.files(20)).toEqual(ok(["src/20.ts"]));
  }
  expect(forge).toEqual([]);
});

it("never reuses the hub's listing as a later tick's cached comparison", async () => {
  const store = cache();
  const observe = (held?: Map<number, string[]>) =>
    observePrFiles(
      "owner/repo",
      [{ ...pr(1), baseRefOid: "tip" }],
      100,
      null,
      undefined,
      store,
      async () => ok(["from-forge"]),
      async () => ok("tip"),
      held,
    );
  await observe(new Map([[1, ["older"]]]));
  const refreshed = await observe(new Map([[1, ["newer"]]]));
  expect(await refreshed.files(1)).toEqual(ok(["newer"]));
  await observe(new Map([[1, ["older"]]]));
  const unheld = await observe();
  expect(await unheld.files(1)).toEqual(ok(["from-forge"]));
});

it("takes the hub's listing only while the base branch's live tip is its base commit", async () => {
  // The hub's pull requests name no tip: the tick reads it, even at a low budget.
  const open = ["tip", "older"].map((baseRefOid, index) => {
    const { baseTipOid: _, ...listed } = pr(index + 1);
    return { ...listed, baseRefOid };
  });
  const held = new Map(open.map((p) => [p.number, ["from-hub"]]));
  for (const skipped of [null, "the forge's budget is low"]) {
    const observed = await observePrFiles(
      "owner/repo",
      open,
      100,
      skipped,
      undefined,
      cache(),
      async () => ok(["from-forge"]),
      async () => ok("tip"),
      held,
    );
    expect(await observed.files(1)).toEqual(ok(["from-hub"]));
    expect(await observed.files(2)).toMatchObject(
      skipped === null
        ? ok(["from-forge"])
        : { ok: false, failure: { code: "deferred" } },
    );
  }
});
