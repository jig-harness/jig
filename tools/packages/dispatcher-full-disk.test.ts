// Scope: what the dispatcher makes of a write that its disk refuses, step by
// step. The installed programs meet the same in first-run-full-disk*.test.ts.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  diskRefusal,
  gitDiskRefusal,
} from "../../packages/dispatcher/src/disk-refusal.ts";
import { attemptRelease } from "../../packages/dispatcher/src/host/attempt-cleanup.ts";
import type { HostPorts } from "../../packages/dispatcher/src/host/attempt.ts";
import { offerClaims } from "../../packages/dispatcher/src/host/claiming.ts";
import { diskWaits } from "../../packages/dispatcher/src/host/disk-waits.ts";
import { finishExecution } from "../../packages/dispatcher/src/host/finished.ts";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import type { KeptLease } from "../../packages/dispatcher/src/host/lease.ts";
import {
  type Offer,
  openSlots,
  type Slot,
} from "../../packages/dispatcher/src/host/slot.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";

const LEASE = "a".repeat(32);
const offer = {
  workId: "issue:12",
  target: { targetKind: "pickup" },
} as unknown as Offer;
const grant = {
  workId: "issue:12",
  attempt: 1,
  leaseId: LEASE,
  serverTimeMs: 1,
} as unknown as Grant;

const refusal = (code: string) =>
  Object.assign(new Error(`${code}: refused`), { code });

/** A write that is refused so many times before it is made. */
function refusedTimes(times: number, write: () => unknown = () => undefined) {
  let left = times;
  return () => {
    if (left-- > 0) throw refusal("ENOSPC");
    return write();
  };
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "jig-full-disk-"));
  return {
    root,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Waits that take no time. `meanwhile` runs at each of them. */
function openWaits(meanwhile: (count: number) => void = () => undefined) {
  const events: (readonly [string, object?])[] = [];
  const changes: number[] = [];
  const ending = new AbortController();
  let count = 0;
  const disk = diskWaits(
    (event, details) => events.push(details ? [event, details] : [event]),
    () => changes.push(disk.waiting().length),
    ending.signal,
    async () => {
      count += 1;
      meanwhile(count);
    },
  );
  return { disk, ending, events, changes, slept: () => count };
}

test.each([
  ["ENOSPC", true],
  ["EDQUOT", true],
  ["EROFS", true],
  ["EIO", true],
  ["SQLITE_FULL", true],
  ["SQLITE_IOERR_WRITE", true],
  ["SQLITE_READONLY_DIRECTORY", true],
  ["SQLITE_CANTOPEN", true],
  ["SQLITE_CONSTRAINT_UNIQUE", false],
  ["SQLITE_FULLER", false],
  ["EACCES", false],
  ["ENOENT", false],
])("%s is a disk that takes no writes now: %p", (code, isOne) => {
  expect(diskRefusal(refusal(code))).toBe(isOne ? code : undefined);
  expect(diskRefusal({ code })).toBeUndefined();
});

test("git's words of this host's disk count, and those of the remote's do not", () => {
  expect(gitDiskRefusal("fatal: write error: No space left on device\n")).toBe(
    "ENOSPC",
  );
  expect(
    gitDiskRefusal("error: x\nfatal: cannot mkdir: Read-only file system"),
  ).toBe("EROFS");
  expect(
    gitDiskRefusal("remote: fatal: write error: No space left on device\n"),
  ).toBeUndefined();
  expect(gitDiskRefusal("error: patch does not apply")).toBeUndefined();
  // An agent names its files.
  for (const line of [
    "error: No space left on device: does not exist in index",
    "error: patch failed: No space left on device:1",
    "error: a: Read-only file system: patch does not apply",
    "fatal: invalid path 'a: No space left on device'",
    "a: Input/output error",
  ])
    expect(gitDiskRefusal(line)).toBeUndefined();
});

test("a refused write is made again until the disk takes it, and is said once", async () => {
  const { disk, events, changes, slept } = openWaits();
  let made = 0;
  expect(
    await disk.until(
      grant,
      refusedTimes(3, () => (made += 1)),
    ),
  ).toBe(true);
  expect([made, slept()]).toEqual([1, 3]);
  expect(events).toEqual([
    ["waiting-for-disk", { workId: "issue:12", attempt: 1, code: "ENOSPC" }],
    ["disk-takes-writes", { workId: "issue:12", attempt: 1 }],
  ]);
  expect(changes).toEqual([1, 0]);
});

test("a publication that waits for something else waits for the disk no more", async () => {
  const { disk, events, changes } = openWaits();
  const approval = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const needed = refusedTimes(2);
  const publishes = disk.until(grant, async (noted) => {
    needed();
    noted();
    asked.resolve();
    await approval.promise;
  });
  await asked.promise;
  expect(disk.waiting()).toEqual([]);
  expect(changes).toEqual([1, 0]);
  approval.resolve();
  expect(await publishes).toBe(true);
  expect(events.map(([event]) => event)).toEqual([
    "waiting-for-disk",
    "disk-takes-writes",
  ]);
});

test("another failure is not waited for, and one attempt's wait is its own", async () => {
  const { disk, events } = openWaits();
  await expect(
    disk.until(grant, () => {
      throw refusal("EACCES");
    }),
  ).rejects.toThrow("EACCES");
  expect(events).toEqual([]);
  const held = Promise.withResolvers<void>();
  const slow = diskWaits(
    () => undefined,
    () => undefined,
    new AbortController().signal,
    () => held.promise,
  );
  const waits = slow.until(grant, refusedTimes(1));
  await Bun.sleep(0);
  expect(slow.waiting()).toEqual([{ workId: "issue:12", code: "ENOSPC" }]);
  expect(await slow.until({ ...grant, workId: "issue:21" }, () => 1)).toBe(
    true,
  );
  held.resolve();
  expect(await waits).toBe(true);
  expect(slow.waiting()).toEqual([]);
});

const proposal = { summary: "Done" };

/** Finish an attempt whose agent left one patch, with some steps refused. */
async function finishWith(
  root: string,
  refused: Partial<Record<"kept" | "exit" | "published", number>>,
  waits: ReturnType<typeof openWaits>,
  signal: AbortSignal,
) {
  const config = {
    attempts: join(root, "attempts"),
    unpublished: join(root, "unpublished"),
  };
  const output = join(config.attempts, LEASE, "output");
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "a.patch"), "the work");
  const steps: string[] = [];
  const step = (name: keyof typeof refused, then?: () => void) =>
    refusedTimes(refused[name] ?? 0, () => {
      steps.push(name);
      then?.();
    });
  const kept = step("kept");
  const exit = step("exit");
  const publish = step("published", () => {
    const [patch] = [join(config.unpublished, LEASE, "a.patch")];
    expect(readFileSync(patch, "utf8")).toBe("the work");
  });
  const reason = await finishExecution(
    {
      config,
      disk: waits.disk,
      proposed: () => void kept(),
      finish: async () => void publish(),
    } as unknown as HostPorts,
    {
      offer,
      grant,
      signal,
      answer: { kind: "proposed", proposal } as never,
    },
    { obstacle: () => undefined, renewNow: () => undefined } as KeptLease,
    undefined,
    async () => void exit(),
  );
  return { config, output, reason, steps };
}

test.each([
  [{ kept: 2 }],
  [{ exit: 2 }],
  [{ published: 2 }],
  [{ kept: 1, exit: 700, published: 1 }],
])(
  "a finished attempt is published once after refusals of %o",
  async (refused) => {
    using place = scratch();
    const waits = openWaits();
    const { signal } = new AbortController();
    const { reason, steps, output } = await finishWith(
      place.root,
      refused,
      waits,
      signal,
    );
    expect(reason).toBe("completed");
    expect(steps).toEqual(["kept", "exit", "published"]);
    expect(existsSync(output)).toBe(false);
    expect(waits.disk.unmoved.size).toBe(0);
  },
);

test.each(["work-stopped", "lease-lost"])(
  "an attempt that ends with %s while the disk is full publishes nothing and keeps its work",
  async (why) => {
    using place = scratch();
    const attempt = new AbortController();
    const waits = openWaits((count) => {
      if (count === 2) attempt.abort(why);
    });
    const { config, reason, steps, output } = await finishWith(
      place.root,
      { kept: 3 },
      waits,
      attempt.signal,
    );
    expect(reason).toBe("stopped");
    // The exit is still told, and nothing was published.
    expect(steps).toEqual(["exit"]);
    expect(readFileSync(join(output, "a.patch"), "utf8")).toBe("the work");
    expect([...waits.disk.unmoved]).toEqual([LEASE]);

    // The disk also refuses the end of the attempt, once.
    const removed: string[] = [];
    const said: unknown[] = [];
    const slots = openSlots(join(place.root, "slots"), join(place.root, "one"));
    const file = slots.open();
    file.write({
      phase: "launched",
      offer,
      grant,
      workspace: {
        identity: { root: { dev: 1, ino: 1 } } as never,
        setupEnded: true,
      },
    });
    const slot: Slot = {
      ...file,
      write: (held) => ending(() => file.write(held)),
    };
    let refusals = 1;
    const ending = (write: () => void) => {
      if (refusals-- > 0) throw refusal("EROFS");
      write();
    };
    const { release } = attemptRelease(
      {
        config,
        disk: waits.disk,
        log: (event: string, details?: object) => said.push([event, details]),
        hub: { release: async () => 5 },
        ledger: { recover: async () => undefined, launchEnded: () => true },
      } as unknown as HostPorts,
      () => ({ remove: async () => void removed.push(LEASE) }),
      waits.ending.signal,
    );
    assert(reason);
    await release(slot, offer, grant, reason);
    expect(removed).toEqual([]);
    expect(existsSync(join(output, "a.patch"))).toBe(true);
    expect(slots.held()).toEqual([]);
    expect(slots.cleanup()).toHaveLength(1);
    // A person finds the files by the log, also when only the next process of
    // this host gives the lease back.
    const kept = [
      "files-kept",
      { workId: grant.workId, attempt: grant.attempt, files: output },
    ];
    expect(said).toContainEqual(kept);
    said.length = 0;
    await release(slots.open(), offer, grant, "host-shutdown", false);
    expect(said).toContainEqual(kept);
    expect(existsSync(join(output, "a.patch"))).toBe(true);
  },
);

test("a host that ends while the disk is full leaves its slot to the next process", async () => {
  using place = scratch();
  const waits = openWaits(() => waits.ending.abort("host-shutdown"));
  const slots = openSlots(join(place.root, "slots"), join(place.root, "one"));
  const file = slots.open();
  file.write({ phase: "launched", offer, grant });
  const released: string[] = [];
  const { release } = attemptRelease(
    {
      config: { attempts: join(place.root, "attempts") },
      disk: waits.disk,
      log: () => undefined,
      hub: { release: async () => released.push("told") },
    } as unknown as HostPorts,
    () => ({ remove: async () => undefined }),
    waits.ending.signal,
  );
  const slot: Slot = {
    ...file,
    write() {
      throw refusal("ENOSPC");
    },
  };
  await release(slot, offer, grant, "host-shutdown");
  expect(released).toEqual([]);
  expect(file.read()?.phase).toBe("launched");
});

test("a grant that the disk refuses is asked for once and saved when it can be", async () => {
  using place = scratch();
  const waits = openWaits();
  const slots = openSlots(join(place.root, "slots"), join(place.root, "one"));
  const file = slots.open();
  let claims = 0;
  const { claim } = offerClaims(
    {
      disk: waits.disk,
      log: () => undefined,
      hub: {
        claim: async () => {
          claims += 1;
          return grant;
        },
      },
    } as unknown as HostPorts,
    waits.ending.signal,
  );
  const save = refusedTimes(2);
  const slot: Slot = {
    ...file,
    write(held) {
      if (held.phase === "granted") save();
      file.write(held);
    },
  };
  expect(await claim(slot, offer)).toBe(grant);
  expect(claims).toBe(1);
  expect(file.read()?.phase).toBe("granted");

  // Nothing is asked for that is not on disk.
  const full: Slot = {
    ...file,
    write() {
      throw refusal("ENOSPC");
    },
  };
  await expect(claim(full, offer)).rejects.toThrow("ENOSPC");
  expect(claims).toBe(1);
});

test.each([
  ["No space left on device", "ENOSPC"],
  ["Read-only file system", "EROFS"],
])(
  "a patch that git cannot write for %p still applies later",
  async (words, code) => {
    using place = scratch();
    const git = requireUnshimmedGit();
    const bin = join(place.root, "bin");
    const full = join(place.root, "full");
    const copy = join(place.root, "copy");
    for (const folder of [bin, copy]) mkdirSync(folder);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" apply "*) if [ -e '${full}' ]; then echo 'error: unable to write file: ${words}' >&2; exit 128; fi;; esac\nexec '${git}' "$@"\n`,
      { mode: 0o755 },
    );
    const path = process.env.PATH ?? "";
    process.env.PATH = `${bin}${delimiter}${path}`;
    try {
      const run = (args: readonly string[], input = "") => {
        const { stdout, exitCode, stderr } = Bun.spawnSync(
          [git, `--git-dir=${copy}`, ...args],
          {
            stdin: Buffer.from(input),
            env: {
              PATH: path,
              HOME: place.root,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_AUTHOR_NAME: "a",
              GIT_AUTHOR_EMAIL: "a@example.com",
              GIT_COMMITTER_NAME: "a",
              GIT_COMMITTER_EMAIL: "a@example.com",
            },
          },
        );
        assert.equal(exitCode, 0, stderr.toString());
        return stdout.toString().trim();
      };
      run(["init", "--quiet", "--bare", copy]);
      const baseSha = run(["commit-tree", run(["mktree"]), "-m", "base"]);
      const repository = gitRepository(
        copy,
        "example-owner/sample",
        {
          committer: { name: "a", email: "a@example.com" },
          forge: { git: "https://forge.example" },
        } as Parameters<typeof gitRepository>[2],
        () => "token",
      );
      const commit = () =>
        repository.commit({
          baseSha,
          title: "The work",
          seconds: 1,
          patch: Buffer.from(
            "diff --git a/a b/a\nnew file mode 100644\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+work\n",
          ),
        });
      writeFileSync(full, "");
      const failed: unknown = await commit().catch((error: unknown) => error);
      expect(diskRefusal(failed)).toBe(code);
      rmSync(full);
      expect((await commit()).files).toMatchObject([{ path: "a" }]);
    } finally {
      process.env.PATH = path;
    }
  },
);

test("a refused write backs off from 5 s to 30 s, resets once taken, and uses pause by default", async () => {
  const delays: number[] = [];
  const ending = new AbortController();
  const disk = diskWaits(
    () => undefined,
    () => undefined,
    ending.signal,
    async (ms) => {
      delays.push(ms);
    },
  );
  // Five refusals before a write succeeds, then another refusal after `taken`.
  const first = refusedTimes(5);
  const second = refusedTimes(1);
  let phase = 0;
  expect(
    await disk.until(grant, (taken) => {
      if (phase === 0) {
        first();
        taken();
        phase = 1;
      }
      second();
    }),
  ).toBe(true);
  expect(delays).toEqual([5_000, 10_000, 20_000, 30_000, 30_000, 5_000]);

  // Default sleep parameter wires the real 5_000 ms pause and respects abort.
  const scheduled: number[] = [];
  const aborting = new AbortController();
  const realWait = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign(
    (run: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      if (run.name === "done" && typeof ms === "number") {
        scheduled.push(ms);
        queueMicrotask(() => aborting.abort());
      }
      return realWait(run, ms, ...rest);
    },
    realWait,
  );
  try {
    const withDefault = diskWaits(
      () => undefined,
      () => undefined,
      aborting.signal,
    );
    expect(await withDefault.until(grant, refusedTimes(2))).toBe(false);
  } finally {
    globalThis.setTimeout = realWait;
  }
  expect(scheduled).toEqual([5_000]);
});
