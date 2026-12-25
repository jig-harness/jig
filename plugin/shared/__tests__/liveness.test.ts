/**
 * One process identity and one lease: the rules every component judges a
 * recorded holder by, on synthetic process tables for the rules and on real
 * processes for the probes.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  captureIdentity,
  decodeIdentity,
  encodeIdentity,
  fence,
  type HostIdentity,
  isAlive,
  isAliveSync,
  isStale,
  judge,
  LEDGER_WINDOW_MIN,
  MUTEX_EXPIRY_MIN,
  ownIdentity,
  type ProcessIdentity,
  relate,
  renewLease,
  SESSION_LEASE_MIN,
  sameHost,
  takeLease,
  thisHost,
} from "../liveness.ts";
import type { ProcessRow } from "../process-table.ts";

const HERE: HostIdentity = {
  hostId: "a".repeat(32),
  host: "box",
  bootId: "boot-now",
};

const HOLDER: ProcessIdentity = {
  ...HERE,
  pid: 4242,
  start: "Tue Nov  4 10:00:00 2026",
};

function row(over: Partial<ProcessRow> = {}): ProcessRow {
  return {
    pid: HOLDER.pid,
    ppid: 1,
    pgid: HOLDER.pid,
    start: HOLDER.start,
    stat: "S",
    args: "drive",
    ...over,
  };
}

/** A pid that has exited: a child run to completion. */
function deadPid(): number {
  const child = Bun.spawnSync([process.execPath, "-e", "0"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(child, 0);
  return child.pid;
}

describe("judging a recorded holder", () => {
  it("reads a holder recorded before this host last restarted as dead, even when its pid runs now", () => {
    const before = { ...HOLDER, bootId: "boot-before" };
    const verdict = judge(before, [row()], HERE);
    expect(verdict).toEqual({
      ok: true,
      value: {
        state: "dead",
        reason: `pid 4242 on box, started ${HOLDER.start} ran before this host last restarted`,
      },
    });
    expect(relate(before, { ...HOLDER })).toBe("dead");
  });

  it("reads a pid now held by a process started at another time as dead", () => {
    const verdict = judge(
      HOLDER,
      [row({ start: "Tue Nov  4 11:07:13 2026" })],
      HERE,
    );
    expect(verdict.ok && verdict.value.state).toBe("dead");
    expect(verdict.ok && verdict.value.reason).toBe(
      `pid 4242 now belongs to a process started Tue Nov  4 11:07:13 2026, not the one started ${HOLDER.start}`,
    );
    expect(
      relate(HOLDER, { ...HOLDER, start: "Tue Nov  4 11:07:13 2026" }),
    ).toBe("dead");
  });

  it("takes a start time shifted by whole quarter hours for one read in another time zone", () => {
    const verdict = judge(
      HOLDER,
      [row({ start: "Tue Nov  4 15:30:00 2026" })],
      HERE,
    );
    expect(!verdict.ok && verdict.failure.code).toBe("unverifiable");
    const dayLater = judge(
      HOLDER,
      [row({ start: "Thu Nov  6 10:00:00 2026" })],
      HERE,
    );
    expect(dayLater.ok && dayLater.value.state).toBe("dead");
  });

  it("compares start times on a civil clock, whatever zone or daylight-saving gap the judge is in", async () => {
    const script = `
      import { ownIdentity, relate } from ${JSON.stringify(fileURLToPath(new URL("../liveness.ts", import.meta.url)))};
      const mine = ownIdentity();
      process.stdout.write(relate(
        { ...mine, start: "Sun Mar 29 02:30:00 2026" },
        { ...mine, start: "Sun Mar 29 03:30:00 2026" },
      ));
    `;
    const proc = Bun.spawn(["bun", "-e", script], {
      env: { ...process.env, TZ: "Europe/Amsterdam" },
      stdout: "pipe",
      stderr: "pipe",
    });
    await expectSpawnExited(proc, 0);
    const out = await new Response(proc.stdout).text();
    expect(out).toBe("unknown");
  });

  it("answers unknown, not dead, when a relation rests on start times that may be one start", () => {
    expect(
      relate(HOLDER, { ...HOLDER, start: "Tue Nov  4 15:30:00 2026" }),
    ).toBe("unknown");
  });

  it("judges a holder recorded under the host's earlier name by its process, not as a foreign one", () => {
    const renamed = { ...HOLDER, host: "box.local" };
    expect(sameHost(renamed, HERE)).toBe(true);
    expect(judge(renamed, [row()], HERE)).toEqual({
      ok: true,
      value: {
        state: "alive",
        reason: "pid 4242 still runs",
      },
    });
    expect(relate(renamed, { ...HOLDER })).toBe("same");
  });

  it("leaves a holder on another host id unknown, even under this host's name", () => {
    const elsewhere = { ...HOLDER, hostId: "b".repeat(32) };
    const verdict = judge(elsewhere, [row()], HERE);
    expect(!verdict.ok && verdict.failure.code).toBe("foreign");
    expect(relate(elsewhere, { ...HOLDER })).toBe("foreign");
  });

  it("compares host names only when either side has no host id", () => {
    expect(sameHost({ host: "box" }, HERE)).toBe(true);
    expect(sameHost({ host: "other" }, HERE)).toBe(false);
    expect(sameHost({ host: "" }, HERE)).toBe(true);
  });

  it("reads a missing pid and an exited one as dead, an unreadable table as unknown", () => {
    expect(judge(HOLDER, [], HERE)).toEqual({
      ok: true,
      value: { state: "dead", reason: "no process has pid 4242 now" },
    });
    const zombie = judge(HOLDER, [row({ stat: "Z" })], HERE);
    expect(zombie.ok && zombie.value.state).toBe("dead");
    const unreadable = judge(HOLDER, null, HERE);
    expect(!unreadable.ok && unreadable.failure.code).toBe("unreadable");
  });

  it("cannot tell a reused pid apart without a recorded start time", () => {
    const verdict = judge({ ...HOLDER, start: "" }, [row()], HERE);
    expect(!verdict.ok && verdict.failure.code).toBe("unverifiable");
  });

  it("tells the same process apart from another one on the same host", () => {
    expect(relate(HOLDER, { ...HOLDER })).toBe("same");
    expect(relate(HOLDER, { ...HOLDER, pid: 7 })).toBe("other");
  });
});

describe("real processes", () => {
  it("captures this process's identity on this host and judges it alive", async () => {
    const captured = await captureIdentity();
    if (!captured.ok) throw new Error(captured.failure.reason);
    const here = thisHost();
    expect(captured.value).toMatchObject({
      hostId: here.hostId,
      bootId: here.bootId,
      pid: process.pid,
    });
    expect(captured.value.start).not.toBe("");
    const verdict = await isAlive(captured.value);
    expect(verdict.ok && verdict.value.state).toBe("alive");
  });

  it("judges a process that has exited dead, by the table and by the quick check", async () => {
    const gone = { ...ownIdentity(), pid: deadPid() };
    const verdict = await isAlive(gone);
    expect(verdict.ok && verdict.value.state).toBe("dead");
    const quick = isAliveSync(gone);
    expect(quick.ok && quick.value.state).toBe("dead");
  });

  it("the quick check reads its own process alive and the same pid under another start time dead", () => {
    const self = ownIdentity();
    const verdict = isAliveSync(self);
    const reused = isAliveSync({ ...self, start: "Thu Jan  1 00:00:00 1970" });
    if (process.platform === "win32") {
      // Windows keeps its locks on a pid that answers, as it always has.
      expect(!verdict.ok && verdict.failure.code).toBe("unverifiable");
      expect(!reused.ok && reused.failure.code).toBe("unverifiable");
    } else {
      expect(verdict.ok && verdict.value.state).toBe("alive");
      expect(reused.ok && reused.value.state).toBe("dead");
    }
  });

  it("every process on this machine reads the same host id", () => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { thisHost } = await import(${JSON.stringify(`${import.meta.dir}/../liveness.ts`)}); console.log(thisHost().hostId);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(child, 0);
    expect(child.stdout.toString().trim()).toBe(thisHost().hostId);
    expect(thisHost().hostId).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("the recorded form", () => {
  it("reads back what it writes, and a record written before host ids", () => {
    expect(decodeIdentity(encodeIdentity(HOLDER))).toEqual(HOLDER);
    const older = { host: "box", bootId: "b", pid: 9, start: "s" };
    expect(decodeIdentity(JSON.stringify(older))).toEqual({
      ...older,
      hostId: "",
    });
    expect(decodeIdentity("9")).toBeNull();
    expect(decodeIdentity({ ...HOLDER, pid: 0 })).toBeNull();
    expect(decodeIdentity("{not json")).toBeNull();
  });
});

describe("the lease", () => {
  const now = Temporal.Instant.from("2026-11-04T10:00:00.000Z");
  const later = (minutes: number) => now.add({ minutes });

  it("holds until its expiry and is stale from then, unless renewed", () => {
    const lease = takeLease(HOLDER, 3, now, 30);
    expect(lease).toEqual({
      holder: HOLDER,
      generation: 3,
      startedAt: "2026-11-04T10:00:00.000Z",
      renewedAt: "2026-11-04T10:00:00.000Z",
      expiresAt: "2026-11-04T10:30:00.000Z",
    });
    expect(isStale(lease, later(29))).toBe(false);
    expect(isStale(lease, later(30))).toBe(true);
    const renewed = renewLease(lease, later(20), 30);
    expect(renewed.startedAt).toBe("2026-11-04T10:00:00.000Z");
    expect(isStale(renewed, later(45))).toBe(false);
  });

  it("is stale at once when its holder is dead, and kept when its expiry does not read", () => {
    const lease = takeLease(HOLDER, 1, now);
    expect(
      isStale(lease, now, { ok: true, value: { state: "dead", reason: "x" } }),
    ).toBe(true);
    expect(isStale({ ...lease, expiresAt: "not a time" }, later(10_000))).toBe(
      false,
    );
  });

  it("fences an act on the generation its holder took", () => {
    expect(fence(4, 4)).toEqual({ ok: true, value: 4 });
    const superseded = fence(4, 5);
    expect(!superseded.ok && superseded.failure.code).toBe("superseded");
    const regressed = fence(4, 3);
    expect(!regressed.ok && regressed.failure.code).toBe("regressed");
  });

  it("names three clocks, the mutex shortest and the session lease longest", () => {
    expect(MUTEX_EXPIRY_MIN).toBeLessThan(LEDGER_WINDOW_MIN);
    expect(LEDGER_WINDOW_MIN).toBeLessThan(SESSION_LEASE_MIN);
  });

  it.skipIf(process.platform === "win32")(
    "isAlive skips ps on a dead pid and uses /proc on Linux after confirmation",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-liveness-nops-"));
      try {
        const psLog = join(dir, "ps.log");
        const realPs = Bun.which("ps") ?? "/bin/ps";
        writeFakeProgram(
          join(dir, "ps"),
          `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(psLog)}
exec ${JSON.stringify(realPs)} "$@"
`,
        );
        const child = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
import { readFileSync, existsSync } from "node:fs";
import { captureIdentity, isAlive } from ${JSON.stringify(fileURLToPath(new URL("../liveness.ts", import.meta.url)))};
const own = await captureIdentity(process.pid);
if (!own.ok) throw new Error("capture failed");
const dead = await isAlive({ ...own.value, pid: 999999999 });
const countBefore = existsSync(${JSON.stringify(psLog)}) ? readFileSync(${JSON.stringify(psLog)}, "utf8").trim().split("\\n").filter(Boolean).length : 0;
const alive1 = await isAlive(own.value);
const alive2 = await isAlive(own.value);
const lines = existsSync(${JSON.stringify(psLog)}) ? readFileSync(${JSON.stringify(psLog)}, "utf8").trim().split("\\n").filter(Boolean) : [];
console.log(JSON.stringify({ dead, alive1, alive2, countBefore, totalCalls: lines.length, usedPsA: lines.some((l) => l.includes("-A")) }));
`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expectSpawnExit(child, 0);
        const seen = JSON.parse(child.stdout.toString().trim());
        expect(seen.dead).toEqual({
          ok: true,
          value: { state: "dead", reason: "no process has pid 999999999 now" },
        });
        expect(seen.alive1.ok && seen.alive1.value.state).toBe("alive");
        expect(seen.alive2.ok && seen.alive2.value.state).toBe("alive");
        // captureIdentity uses single-pid `ps -p` (1 call), dead pid uses 0 calls,
        // first isAlive uses single-pid `ps -p` (1 call), second hits confirmed cache (0 calls).
        expect(seen.countBefore).toBe(1);
        expect(seen.totalCalls).toBe(2);
        expect(seen.usedPsA).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("own identity", () => {
  const liveness = fileURLToPath(new URL("../liveness.ts", import.meta.url));
  const fileLock = fileURLToPath(new URL("../file-lock.ts", import.meta.url));

  /** A `ps` that fails until `readable` exists, logging every call. */
  function flakyPs(dir: string): {
    env: NodeJS.ProcessEnv;
    readable: string;
    psLog: string;
  } {
    const psLog = join(dir, "ps.log");
    const readable = join(dir, "readable");
    const realPs = Bun.which("ps") ?? "/bin/ps";
    writeFakeProgram(
      join(dir, "ps"),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(psLog)}
if [ ! -e ${JSON.stringify(readable)} ]; then
  printf 'transient process-table failure\\n' >&2
  exit 2
fi
exec ${JSON.stringify(realPs)} "$@"
`,
    );
    return {
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
      },
      readable,
      psLog,
    };
  }

  it.skipIf(process.platform === "win32")(
    "settles once the process table recovers and keeps knowing its first form",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-liveness-own-"));
      try {
        const ps = flakyPs(dir);
        const child = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
import { readFileSync, writeFileSync } from "node:fs";
import { encodeIdentity, isOwnIdentity, ownIdentity } from ${JSON.stringify(liveness)};
const first = ownIdentity();
const again = ownIdentity();
writeFileSync(${JSON.stringify(ps.readable)}, "1");
const began = performance.now();
let settled = ownIdentity();
while (settled.start === "" && performance.now() - began < 10000) settled = ownIdentity();
const elapsed = performance.now() - began;
const later = ownIdentity();
const calls = readFileSync(${JSON.stringify(ps.psLog)}, "utf8").trim().split("\\n").filter(Boolean).length;
console.log(JSON.stringify({
  first, again, settled, later, calls, elapsed,
  ownFirst: isOwnIdentity(encodeIdentity(first)),
  ownSettled: isOwnIdentity(encodeIdentity(settled)),
  ownOther: isOwnIdentity(encodeIdentity({ ...settled, pid: settled.pid + 1 })),
  ownStranger: isOwnIdentity(encodeIdentity({ ...settled, start: "Mon Jan  1 00:00:00 2001" })),
}));
`,
          ],
          { env: ps.env, stdout: "pipe", stderr: "pipe" },
        );
        expectSpawnExit(child, 0);
        const seen = JSON.parse(child.stdout.toString().trim());
        expect(seen.first.start).toBe("");
        expect(seen.again).toEqual(seen.first);
        expect(seen.settled.start).not.toBe("");
        expect({ ...seen.settled, start: "" }).toEqual(seen.first);
        expect(seen.later).toEqual(seen.settled);
        expect(seen.ownFirst).toBe(true);
        expect(seen.ownSettled).toBe(true);
        expect(seen.ownOther).toBe(false);
        expect(seen.ownStranger).toBe(false);
        // A second between reads while unsettled, none once settled.
        expect(seen.calls).toBeLessThanOrEqual(
          2 + Math.ceil(seen.elapsed / 1000),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not start a slow process table again on the next call",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-liveness-own-slow-"));
      try {
        const psLog = join(dir, "ps.log");
        writeFakeProgram(
          join(dir, "ps"),
          `#!/bin/sh
printf 'read\\n' >> ${JSON.stringify(psLog)}
sleep 1.2
exit 2
`,
        );
        const child = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
import { ownIdentity } from ${JSON.stringify(liveness)};
for (let call = 0; call < 3; call++)
  if (ownIdentity().start !== "") process.exit(3);
`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expectSpawnExit(child, 0);
        expect(readFileSync(psLog, "utf8")).toBe("read\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "a live owner keeps a lock it took while its own start was unread",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-liveness-own-lock-"));
      try {
        const ps = flakyPs(dir);
        const locks = join(dir, "locks");
        const held = join(dir, "held");
        const release = join(dir, "release");
        const owner = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
import { existsSync, writeFileSync } from "node:fs";
import { ownIdentity } from ${JSON.stringify(liveness)};
import { withFileLock } from ${JSON.stringify(fileLock)};
if (ownIdentity().start !== "") process.exit(3);
const taken = await withFileLock("k", async () => {
  writeFileSync(${JSON.stringify(ps.readable)}, "1");
  writeFileSync(${JSON.stringify(held)}, "1");
  const began = performance.now();
  while (!existsSync(${JSON.stringify(release)}) && performance.now() - began < 30000)
    await new Promise((done) => setTimeout(done, 20));
  return ownIdentity().start !== "";
}, { root: ${JSON.stringify(locks)}, name: "own" });
process.exit(taken?.value === true ? 0 : 4);
`,
          ],
          { env: ps.env, stdout: "pipe", stderr: "pipe" },
        );
        const began = performance.now();
        while (!(await Bun.file(held).exists())) {
          if (performance.now() - began > 20000)
            throw new Error("owner never took the lock");
          await Bun.sleep(20);
        }
        const contender = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
import { tryFileLockSync, withFileLock } from ${JSON.stringify(fileLock)};
const quick = tryFileLockSync("k", () => true, { root: ${JSON.stringify(locks)}, name: "own" });
const waited = await withFileLock("k", async () => true, { root: ${JSON.stringify(locks)}, name: "own", waitMs: 1500 });
console.log(JSON.stringify({ quick, waited }));
`,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        await Bun.write(release, "1");
        expectSpawnExit(contender, 0);
        expect(JSON.parse(contender.stdout.toString().trim())).toEqual({
          quick: null,
          waited: null,
        });
        await expectSpawnExited(owner, 0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
