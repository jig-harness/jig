import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  afterApproval,
  approvalsIn,
  soonerDiskRetry,
} from "./first-run-host.ts";

const LEASE = join(
  import.meta.dir,
  "../../packages/dispatcher/src/host/lease.ts",
);

test("an approval ends the wait for it, and no other pause of the dispatcher", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-after-approval-"));
  try {
    writeFileSync(
      join(cwd, "preload.js"),
      `globalThis.setTimeout = ${afterApproval(cwd)};`,
    );
    // Both begin to wait before the approval is there, the Hub's retry first.
    writeFileSync(
      join(cwd, "waits.ts"),
      `import { appendFileSync } from "node:fs";
import { pause } from ${JSON.stringify(LEASE)};
const { signal } = new AbortController();
async function untilAnswered() { await pause(5_000, signal); return "the Hub's retry"; }
async function approved() { await pause(5_000, signal); return "the approval"; }
const began = performance.now();
const waits = [untilAnswered(), approved()];
appendFileSync(${JSON.stringify(approvalsIn(cwd))}, ".");
const first = await Promise.race(waits);
console.log(first, performance.now() - began < 4_000 ? "at once" : "late");
process.exit();
`,
    );
    const child = Bun.spawn(
      [process.execPath, "--preload", "./preload.js", "waits.ts"],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0);
    expect(stdout.trim()).toBe("the approval at once");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

const SOONER = join(import.meta.dir, "hub-sources-sooner-preload.ts");
const CLOCK = join(
  import.meta.dir,
  "../../packages/hub/src/adapters/system-clock.ts",
);

test("the sooner-intake preload shortens only refreshLoop's collapse sleep", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-sooner-preload-"));
  try {
    writeFileSync(
      join(cwd, "waits.ts"),
      `import { createSystemClock } from ${JSON.stringify(CLOCK)};
const clock = createSystemClock();
function bounded() {
  return new Promise<string>((resolve) => {
    setTimeout(() => resolve("recovery-deadline"), 5_000);
  });
}
async function refreshOnce() {
  await Promise.resolve();
  return bounded();
}
async function step(run: () => Promise<string>) {
  return await run();
}
async function refreshLoop() {
  const deadline = step(refreshOnce);
  const collapse = clock.sleep(10_000).then(() => "collapse");
  return await Promise.race([deadline, collapse]);
}
const began = performance.now();
const first = await refreshLoop();
console.log(first, performance.now() - began < 4_000 ? "sooner" : "late");
process.exit();
`,
    );
    const child = Bun.spawn(
      [process.execPath, "--preload", SOONER, "waits.ts"],
      {
        cwd,
        env: { ...process.env, JIG_TEST_SOURCES_URL: "http://127.0.0.1:1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0);
    expect(stdout.trim()).toBe("collapse sooner");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

const DISK_WAITS = join(
  import.meta.dir,
  "../../packages/dispatcher/src/host/disk-waits.ts",
);

test("the sooner-disk-retry preload shortens only diskWaits.until and no other 5 s timer", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-sooner-disk-retry-"));
  try {
    writeFileSync(
      join(cwd, "preload.js"),
      `globalThis.setTimeout = ${soonerDiskRetry()};`,
    );
    writeFileSync(
      join(cwd, "waits.ts"),
      `import { diskWaits } from ${JSON.stringify(DISK_WAITS)};
import { pause } from ${JSON.stringify(LEASE)};
const { signal } = new AbortController();
// Race diskWaits.until against three other 5 s waits:
// 1. another dispatcher pause(5_000, signal) (untilAnswered),
// 2. a direct 5 s setTimeout (e.g. a client deadline) nested inside until's write callback,
// 3. a nested pause(5_000, signal) inside until's write callback.
const disk = diskWaits(() => undefined, () => undefined, signal);
const refusal = () => Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });

// Prove every backoff step (5s, 10s, 20s, 30s) in diskWaits.until is shortened:
// 4 refusals = 200 + 400 + 800 + 1200 = 2.6 s instead of 65 s.
let tries = 0;
const began = performance.now();
let nestedDeadlineWon = false;
let nestedPauseWon = false;
const otherRetry = (async function untilAnswered() {
  await pause(5_000, signal);
  return "untilAnswered";
})();
const nestedDeadline = disk.until({ workId: "issue:2" }, async () => {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      nestedDeadlineWon = true;
      resolve();
    }, 5_000);
  });
});
const nestedPause = disk.until({ workId: "issue:3" }, async () => {
  await pause(5_000, signal);
  nestedPauseWon = true;
});
const diskBackoff = disk.until({ workId: "issue:1" }, () => {
  if (tries++ < 4) throw refusal();
  return "disk-retried";
});
const first = await Promise.race([
  diskBackoff.then(() => "disk-retried"),
  otherRetry,
  nestedDeadline.then(() => "nested-deadline"),
  nestedPause.then(() => "nested-pause"),
]);
const elapsed = performance.now() - began;
console.log(
  JSON.stringify({
    first,
    tries,
    sooner: elapsed >= 2_000 && elapsed < 4_500,
    nestedDeadlineWon,
    nestedPauseWon,
  }),
);
process.exit();
`,
    );
    const child = Bun.spawn(
      [process.execPath, "--preload", "./preload.js", "waits.ts"],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0);
    expect(JSON.parse(stdout.trim())).toEqual({
      first: "disk-retried",
      tries: 5,
      sooner: true,
      nestedDeadlineWon: false,
      nestedPauseWon: false,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
