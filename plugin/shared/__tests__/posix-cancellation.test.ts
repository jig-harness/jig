import { expect, test } from "bun:test";
import { createPosixCancellationTracker } from "../posix-cancellation.ts";
import { preciseLinuxSubtree, type ProcessRow } from "../process-table.ts";

const SELF = 100;
const OWN_PGID = 100;

function row(
  pid: number,
  ppid: number,
  pgid: number,
  start = `s-${pid}`,
  stat = "S",
): ProcessRow {
  return { pid, ppid, pgid, start, stat, args: `proc-${pid}` };
}

test("refreshes newly spawned detached groups during SIGKILL escalation", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 200),
    row(201, 200, 200),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });
  const root = { pid: 200, stillOwned: () => true };

  tracker.signal([root], "SIGTERM");
  expect(calls).toEqual([{ target: -200, signal: "SIGTERM" }]);

  // During the grace period, descendant 201 spawns a new detached group 300.
  rows = [...rows, row(300, 201, 300), row(301, 300, 300)];
  calls.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(calls).toEqual([
    { target: -200, signal: "SIGKILL" },
    { target: -300, signal: "SIGKILL" },
  ]);
});

test("revalidates creation identities and refuses reused descendant or root PGIDs on SIGKILL", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] | null = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 200, "root-1"),
    row(300, 200, 300, "desc-1"),
    row(400, 200, 400, "desc-2"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });
  let owned = true;
  const root = { pid: 200, stillOwned: () => owned };

  tracker.signal([root], "SIGTERM");
  expect(calls).toEqual([
    { target: -200, signal: "SIGTERM" },
    { target: -300, signal: "SIGTERM" },
    { target: -400, signal: "SIGTERM" },
  ]);

  // 200 exits and PID 200 is reused by an unrelated process; 300 exits and
  // PGID 300 is reused with a different start identity; 400 remains ours.
  owned = false;
  rows = [
    row(SELF, 1, OWN_PGID),
    row(200, 999, 200, "unrelated-root"),
    row(300, 999, 300, "unrelated-desc"),
    row(400, 1, 400, "desc-2"),
  ];
  calls.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(calls).toEqual([{ target: -400, signal: "SIGKILL" }]);
});

test("withholds kills for captured descendants when escalation snapshot is unreadable or empty-start", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] | null = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 200, "root-1"),
    row(300, 200, 300, "desc-1"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });
  const root = { pid: 200, stillOwned: () => true };

  tracker.signal([root], "SIGTERM");
  expect(calls).toEqual([
    { target: -200, signal: "SIGTERM" },
    { target: -300, signal: "SIGTERM" },
  ]);

  // Unreadable start on 300 cannot authorize signalling -300.
  rows = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 200, "root-1"),
    row(300, 1, 300, ""),
  ];
  calls.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(calls).toEqual([{ target: -200, signal: "SIGKILL" }]);

  // Missing process table fails closed for captured descendants while still signalling live root.
  rows = null;
  calls.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(calls).toEqual([{ target: -200, signal: "SIGKILL" }]);
});

test("preserves ownership witnesses when leader exits with surviving group members", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  // Leader 200 has already exited; member 201 remains in group 200 with nested detached 300.
  let rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID),
    row(201, 1, 200, "member-201"),
    row(300, 201, 300, "nested-300"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });

  tracker.captureOnLeaderExit(200);
  // Member 201 later spawns another detached group 305 before cancellation arrives.
  rows = [...rows, row(305, 201, 305, "nested-305")];
  tracker.signal([{ pid: 200, stillOwned: () => false }], "SIGTERM");
  expect(calls).toEqual([
    { target: -200, signal: "SIGTERM" },
    { target: -300, signal: "SIGTERM" },
    { target: -305, signal: "SIGTERM" },
  ]);
});

test("does not adopt an unled group after a clean leader exit with no surviving members", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID),
    row(501, 1, 200, "unrelated-member"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });

  tracker.markLeaderExited(200);
  tracker.signal([{ pid: 200, stillOwned: () => false }], "SIGKILL");
  expect(calls).toEqual([]);
});

test("falls back to individual child kill when group signal fails while child is live", () => {
  const fallback: NodeJS.Signals[] = [];
  const killed: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] | null = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 999, "moved-child"),
  ];
  let owned = true;
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      killed.push({ target, signal });
      if (target < 0) {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
    },
  });
  const root = {
    pid: 200,
    stillOwned: () => owned,
    fallbackKill: (signal: NodeJS.Signals) => {
      fallback.push(signal);
    },
  };

  tracker.signal([root], "SIGTERM");
  expect(killed).toEqual([{ target: -999, signal: "SIGTERM" }]);
  expect(fallback).toEqual(["SIGTERM"]);

  // Also falls back when the process table is unavailable and -root throws.
  rows = null;
  killed.length = 0;
  fallback.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(killed).toEqual([{ target: -200, signal: "SIGKILL" }]);
  expect(fallback).toEqual(["SIGKILL"]);

  // Never falls back to child.kill once the child is no longer owned.
  owned = false;
  killed.length = 0;
  fallback.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(killed).toEqual([]);
  expect(fallback).toEqual([]);
});

test("never signals own process group when a child shares ownPgid", () => {
  const killed: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, OWN_PGID, "child-in-own-pgid"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      killed.push({ target, signal });
    },
  });

  tracker.signal([{ pid: 200, stillOwned: () => true }], "SIGTERM");
  expect(killed).toEqual([{ target: 200, signal: "SIGTERM" }]);
});

test("skips fallbackKill once a witnessed root disappears or is reused by another parent", () => {
  const fallback: NodeJS.Signals[] = [];
  const killed: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 200, "root-1"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      killed.push({ target, signal });
    },
  });
  const root = {
    pid: 200,
    stillOwned: () => true,
    fallbackKill: (signal: NodeJS.Signals) => {
      fallback.push(signal);
    },
  };

  tracker.signal([root], "SIGTERM");
  expect(killed).toEqual([{ target: -200, signal: "SIGTERM" }]);
  expect(fallback).toEqual([]);

  // Root exits and disappears before SIGKILL; do not fire fallbackKill on a gone/potentially reused PGID.
  rows = [row(SELF, 1, OWN_PGID)];
  killed.length = 0;
  tracker.signal([root], "SIGKILL");
  expect(killed).toEqual([]);
  expect(fallback).toEqual([]);

  // Root PID reused by another parent; still never fire fallbackKill.
  rows = [row(SELF, 1, OWN_PGID), row(200, 999, 200, "reused")];
  tracker.signal([root], "SIGKILL");
  expect(killed).toEqual([]);
  expect(fallback).toEqual([]);
});

test("does not signal a numeric PGID after a failed leader-exit capture when stillOwned is false", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] | null = null;
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });

  // Leader-exit snapshot fails: no process identity was retained.
  tracker.captureOnLeaderExit(200);

  // Later unreadable snapshot must not signal -200 once the child is no longer owned.
  tracker.signal([{ pid: 200, stillOwned: () => false }], "SIGTERM");
  expect(calls).toEqual([]);

  // A subsequent readable snapshot with an unrelated group 200 also must not signal -200.
  rows = [row(SELF, 1, OWN_PGID), row(501, 1, 200, "unrelated-member")];
  tracker.signal([{ pid: 200, stillOwned: () => false }], "SIGKILL");
  expect(calls).toEqual([]);
});

test("does not adopt a new child of selfPid reusing a root PID after leader exit", () => {
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID),
    row(200, SELF, 200, "new-child-reusing-200"),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });

  tracker.markLeaderExited(200);
  tracker.signal([{ pid: 200, stillOwned: () => false }], "SIGKILL");
  expect(calls).toEqual([]);
});

test.skipIf(process.platform !== "linux")(
  "rejects coarse-only Linux fallback identities when /proc/<pid>/stat cannot be read",
  () => {
    const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const coarse = "Mon Oct 19 12:34:56 2026";
    let rows: ProcessRow[] = [
      row(SELF, 1, OWN_PGID, coarse),
      row(200, SELF, 200, coarse),
      row(300, 200, 300, coarse),
    ];
    let allowDescProc = false;
    const tracker = createPosixCancellationTracker({
      selfPid: SELF,
      table: () => rows,
      enrich: (input, seeds) =>
        preciseLinuxSubtree(input, seeds, (path) => {
          if (path === "/proc/200/stat")
            return `200 (root) S ${SELF} 200 ${Array(16).fill("0").join(" ")} 1001 0 0`;
          if (path === "/proc/300/stat" && allowDescProc)
            return `300 (desc) S 200 300 ${Array(16).fill("0").join(" ")} 2002 0 0`;
          throw new Error("EACCES");
        }),
      kill: (target, signal) => {
        calls.push({ target, signal });
      },
    });
    let owned = true;
    const root = { pid: 200, stillOwned: () => owned };

    // First capture: 200 gets a precise Linux tick, 300 falls back to coarse 1s lstart.
    tracker.signal([root], "SIGTERM");
    expect(calls).toEqual([{ target: -200, signal: "SIGTERM" }]);

    // Root exits and PID 300 is reused within the same second; /proc/300/stat still fails.
    owned = false;
    rows = [row(SELF, 1, OWN_PGID, coarse), row(300, 999, 300, coarse)];
    calls.length = 0;
    tracker.signal([root], "SIGKILL");
    expect(calls).toEqual([]);

    // Contrast: with a readable /proc/<pid>/stat tick, 300 IS captured and revalidated.
    allowDescProc = true;
    owned = true;
    rows = [
      row(SELF, 1, OWN_PGID, coarse),
      row(200, SELF, 200, coarse),
      row(300, 200, 300, coarse),
    ];
    const preciseCalls: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const preciseTracker = createPosixCancellationTracker({
      selfPid: SELF,
      table: () => rows,
      enrich: (input, seeds) =>
        preciseLinuxSubtree(input, seeds, (path) => {
          if (path === "/proc/200/stat")
            return `200 (root) S ${SELF} 200 ${Array(16).fill("0").join(" ")} 1001 0 0`;
          if (path === "/proc/300/stat" && allowDescProc) {
            const current = rows.find((r) => r.pid === 300);
            if (!current) throw new Error("missing row 300");
            return `300 (desc) S ${current.ppid} ${current.pgid} ${Array(16).fill("0").join(" ")} 2002 0 0`;
          }
          throw new Error("EACCES");
        }),
      kill: (target, signal) => {
        preciseCalls.push({ target, signal });
      },
    });
    preciseTracker.signal([root], "SIGTERM");
    expect(preciseCalls).toEqual([
      { target: -200, signal: "SIGTERM" },
      { target: -300, signal: "SIGTERM" },
    ]);

    // If /proc/300/stat later becomes unreadable on SIGKILL, withhold signalling -300.
    allowDescProc = false;
    owned = false;
    rows = [row(SELF, 1, OWN_PGID, coarse), row(300, 1, 300, coarse)];
    preciseCalls.length = 0;
    preciseTracker.signal([root], "SIGKILL");
    expect(preciseCalls).toEqual([]);

    // Once /proc/300/stat recovers with the same tick, the witness is still retained and signalled.
    allowDescProc = true;
    preciseCalls.length = 0;
    preciseTracker.signal([root], "SIGKILL");
    expect(preciseCalls).toEqual([{ target: -300, signal: "SIGKILL" }]);
  },
);

test("enriches orphaned members of newly discovered detached groups before filtering", () => {
  const seenSeeds: number[] = [];
  const coarse = "Mon Oct 19 12:34:56 2026";
  const rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID, coarse),
    row(200, SELF, 200, coarse),
    row(300, 200, 300, coarse),
    row(301, 1, 300, coarse),
  ];
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    platform: "linux",
    table: () => rows,
    enrich: (input, seeds) => {
      const set = new Set(seeds);
      seenSeeds.push(...set);
      return input.map((r) =>
        set.has(r.pid)
          ? { ...r, start: `${r.start} [linux-start:${r.pid}]` }
          : r,
      );
    },
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });

  tracker.signal([{ pid: 200, stillOwned: () => true }], "SIGTERM");
  expect(seenSeeds).toContain(301);
  expect(calls).toEqual([
    { target: -200, signal: "SIGTERM" },
    { target: -300, signal: "SIGTERM" },
  ]);
});

test("descendantsGone tracks captured detached descendants, zombies, uncertainty, and PID reuse", async () => {
  const coarse = "Mon Oct 19 12:34:56 2026";
  const rootStart = `${coarse} [linux-start:100]`;
  const descStart = `${coarse} [linux-start:200]`;
  let rows: ProcessRow[] | null = [
    row(SELF, 1, OWN_PGID, `${coarse} [linux-start:1]`),
    row(200, SELF, 200, rootStart),
    row(300, 200, 300, descStart),
  ];
  const noopKill = () => {
    // Signals are not under test here.
  };
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    platform: "linux",
    table: () => rows,
    kill: noopKill,
  });

  tracker.signal([{ pid: 200, stillOwned: () => true }], "SIGTERM");
  // Root 200 exits while detached 300 remains alive.
  rows = [
    row(SELF, 1, OWN_PGID, `${coarse} [linux-start:1]`),
    row(300, 1, 300, descStart),
  ];
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Unreadable snapshot fails closed (not confirmed gone).
  rows = null;
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Precision loss on 300 (coarse fallback) fails closed without dropping the witness.
  rows = [
    row(SELF, 1, OWN_PGID, `${coarse} [linux-start:1]`),
    row(300, 1, 300, coarse),
  ];
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Zombie-only detached descendant counts as gone.
  rows = [
    row(SELF, 1, OWN_PGID, `${coarse} [linux-start:1]`),
    row(300, 1, 300, descStart, "Z"),
  ];
  expect(await tracker.descendantsGone(200)).toBe(true);

  // Once 300 is reused with a different strong identity, descendantsGone confirms true.
  rows = [
    row(SELF, 1, OWN_PGID, `${coarse} [linux-start:1]`),
    row(300, 999, 300, `${coarse} [linux-start:999]`),
  ];
  expect(await tracker.descendantsGone(200)).toBe(true);

  // Failed leader-exit capture cannot confirm descendantsGone.
  const failedTracker = createPosixCancellationTracker({
    selfPid: SELF,
    platform: "linux",
    table: () => null,
    kill: noopKill,
  });
  failedTracker.captureOnLeaderExit(200);
  expect(await failedTracker.descendantsGone(200)).toBe(false);
});

test("preserves uncertainty across an unreadable intermediate's subtree after the intermediate exits", async () => {
  const coarse = "Mon Oct 19 12:34:56 2026";
  const selfStart = `${coarse} [linux-start:1]`;
  const rootStart = `${coarse} [linux-start:100]`;
  const childStart = `${coarse} [linux-start:400]`;
  const grandStart = `${coarse} [linux-start:500]`;
  const calls: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID, selfStart),
    row(200, SELF, 200, rootStart),
    row(300, 200, 300, ""),
    row(400, 300, 400, childStart),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    platform: "linux",
    table: () => rows,
    kill: (target, signal) => {
      calls.push({ target, signal });
    },
  });

  tracker.signal([{ pid: 200, stillOwned: () => true }], "SIGTERM");
  // Unreadable intermediate 300 must not authorize signalling -300 or its child -400.
  expect(calls).toEqual([{ target: -200, signal: "SIGTERM" }]);

  // Root 200 and unreadable intermediate 300 exit; detached child 400 survives and spawns 500.
  rows = [
    row(SELF, 1, OWN_PGID, selfStart),
    row(400, 1, 400, childStart),
    row(500, 400, 500, grandStart),
  ];
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Even after 400 exits, its child 500 remains uncertain until it disappears too.
  rows = [row(SELF, 1, OWN_PGID, selfStart), row(500, 1, 500, grandStart)];
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Once the whole untraversed subtree is gone, descendantsGone confirms true.
  rows = [row(SELF, 1, OWN_PGID, selfStart)];
  expect(await tracker.descendantsGone(200)).toBe(true);
});

test("revalidates stale witnesses before excluding children of an unknown process", async () => {
  const coarse = "Mon Oct 19 12:34:56 2026";
  const selfStart = `${coarse} [linux-start:1]`;
  const rootStart = `${coarse} [linux-start:100]`;
  const oldWitnessStart = `${coarse} [linux-start:400]`;
  const reusedChildStart = `${coarse} [linux-start:999]`;
  let rows: ProcessRow[] = [
    row(SELF, 1, OWN_PGID, selfStart),
    row(200, SELF, 200, rootStart),
    row(300, 200, 300, ""),
    row(400, 200, 400, oldWitnessStart),
  ];
  const tracker = createPosixCancellationTracker({
    selfPid: SELF,
    platform: "linux",
    table: () => rows,
    kill: () => {
      // Signals are not under test here.
    },
  });

  // Snapshot 1: 400 is witnessed under 200; 300 is unreadable and added to unknownPids.
  tracker.signal([{ pid: 200, stillOwned: () => true }], "SIGTERM");

  // Snapshot 2: old 400 exited and PID 400 is reused by a detached child of unknown 300.
  rows = [
    row(SELF, 1, OWN_PGID, selfStart),
    row(300, 1, 300, ""),
    row(400, 300, 400, reusedChildStart),
  ];
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Snapshot 3: unknown parent 300 exits while its child 400 keeps running.
  rows = [
    row(SELF, 1, OWN_PGID, selfStart),
    row(400, 1, 400, reusedChildStart),
  ];
  expect(await tracker.descendantsGone(200)).toBe(false);

  // Snapshot 4: once 400 exits, descendantsGone confirms true.
  rows = [row(SELF, 1, OWN_PGID, selfStart)];
  expect(await tracker.descendantsGone(200)).toBe(true);
});
