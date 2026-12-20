/**
 * The ledger's beat (`lib/driver/ledger-beat.ts`) against the fake forge: a
 * running drive's heartbeat is renewed from a timer through whatever the
 * driver awaits, renewing nothing else and sending two billed requests;
 * never over a successor's claim, another driver's ledger or a stopped one.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  LEDGER_BEAT_SECONDS,
  LEDGER_TAKEOVER_BEATS,
} from "../../../plugin/shared/liveness.ts";
import {
  currentIso,
  currentMs,
  isoFromMs,
} from "../../../plugin/shared/time.ts";
import {
  type FakeForge,
  SCRIPTS,
  driverEnv,
  fakeForge,
  forgeComment,
} from "../../../plugin/shared/__tests__/ledger-forge-fixtures.ts";
import {
  type Ledger,
  ledgerFromState,
  parseLedger,
  renderClaim,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { ledgerBody } from "./ledger-body.ts";

const module = (...path: string[]) =>
  JSON.stringify(join(SCRIPTS, "lib", ...path));
const OWN = "wt-bbbbbbbbbbbbbbbb";
const OLD = "2026-10-01T11:00:00.000Z";

/** PR #999's ledger at generation 3, naming this suite's driver running. */
function running(driver: Partial<Ledger["driver"]> = {}): Ledger {
  return ledgerFromState(
    { ...freshState(999), rounds: 2, phase: "pass" },
    {
      generation: 3,
      driver: {
        actor: OWN,
        clone: "clone-b",
        heartbeat: OLD,
        state: "running",
        ...driver,
      },
      narrative: ["What the last round left."],
      claims: [],
    },
  );
}

const onForge = (ledger: Ledger, ...others: unknown[]): FakeForge =>
  fakeForge([forgeComment(40, ledgerBody(ledger)), ...others], {
    login: "drive-bot",
  });

function ledgerOn(forge: FakeForge): Ledger {
  const parsed = parseLedger(forge.comments()[0]?.body ?? "");
  if (parsed?.kind !== "ledger") throw new Error("no ledger on the forge");
  return parsed.ledger;
}

const claimNow = (clone: string, generation: number) =>
  renderClaim({
    actor: "wt-cccccccccccccccc",
    clone,
    generation,
    at: currentIso(),
  });

const patches = (forge: FakeForge) =>
  forge.calls().filter((c) => c.includes("PATCH"));

/** Run `body` as clone-b's driver, the beat and mirror modules in scope. */
async function probe(
  forge: FakeForge,
  body: string,
  env: Record<string, string> = {},
) {
  const code = `const { startLedgerBeat } = await import(${module("driver", "ledger-beat.ts")});
const { driverRuntime } = await import(${module("driver", "runtime.ts")});
const m = await import(${module("state", "ledger-mirror.ts")});
const { resolveStateDir } = await import(${module("state", "store.ts")});
const fs = await import("node:fs");
const driver = JSON.parse(process.env.DRIVE_PR_LEDGER_DRIVER);
const refresh = async () => JSON.stringify(await m.refreshHeartbeat("999", await resolveStateDir(), driver));
const forge = ${JSON.stringify(forge.dir)};
const heartbeat = () => fs.readFileSync(forge + "/comments.json", "utf8").match(/heartbeat\\\\":\\\\"([^\\\\]+)/)?.[1];
const pause = (name) => fs.writeFileSync(forge + "/" + name, "");
const resume = (name) => fs.rmSync(forge + "/" + name);
const until = async (what, met) => { const end = Date.now() + 20_000; while (!met()) { if (Date.now() > end) throw new Error("never: " + what); await Bun.sleep(5); } };
${body}`;
  const proc = Bun.spawn([process.execPath, "-e", code], {
    cwd: forge.repo,
    env: { ...forge.env, DRIVE_PR_LEDGER_DRIVER: driverEnv("clone-b"), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("one beat", () => {
  it("renews the heartbeat and declares the beat, leaving the rest of the ledger as it was", async () => {
    const forge = onForge(running());
    const before = ledgerOn(forge);
    const started = currentMs();
    const r = await probe(forge, `console.log(await refresh());`);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout)).toEqual({ kind: "written", why: "" });
    const after = ledgerOn(forge);
    expect(Date.parse(after.driver.heartbeat)).toBeGreaterThanOrEqual(started);
    expect(after).toEqual({
      ...before,
      driver: {
        ...before.driver,
        heartbeat: after.driver.heartbeat,
        beatSeconds: LEDGER_BEAT_SECONDS,
      },
    });
  });

  it("sends two billed requests once the comments have been read: the update and its read-back", async () => {
    // The driver's own login wrote the ledger, so no author is looked up.
    const forge = fakeForge(
      [forgeComment(40, ledgerBody(running()), "drive-bot")],
      { login: "drive-bot" },
    );
    const remote = "https://github.com/example-org/example-repo.git";
    expectSpawnExit(
      Bun.spawnSync(["git", "remote", "add", "origin", remote], {
        cwd: forge.repo,
        env: forge.env,
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
    );
    const r = await probe(
      forge,
      `await refresh(); fs.writeFileSync(forge + "/answers.log", ""); fs.writeFileSync(forge + "/calls.log", ""); console.log(await refresh());`,
      { JIG_GH_CACHE_DIR: mkdtempSync(join(forge.dir, "..", "gh-cache-")) },
    );
    expectSpawnExit(r, 0);
    const answers = readFileSync(join(forge.dir, "answers.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ")[0]);
    expect(answers.filter((a) => a !== "304")).toEqual(["PATCH", "200"]);
    // Every call it made is one of those answers: none goes unlisted.
    expect(forge.calls()).toHaveLength(answers.length);
  });

  it("writes nothing over a newer claim, another driver's ledger, or its own stopped one", async () => {
    for (const [forge, kind] of [
      [
        onForge(
          running(),
          forgeComment(80, claimNow("clone-c", 3), "other-bot"),
        ),
        "displaced",
      ],
      [onForge(running({ clone: "clone-a" })), "unpublished"],
      [onForge(running({ actor: "wt-cccccccccccccccc" })), "unpublished"],
      [fakeForge([], { login: "drive-bot" }), "unpublished"],
      [onForge(running({ state: "stopped", exit: 8 })), "lost"],
    ] as const) {
      const r = await probe(forge, `console.log(await refresh());`);
      expectSpawnExit(r, 0);
      expect(JSON.parse(r.stdout)).toMatchObject({ kind });
      expect(patches(forge)).toEqual([]);
    }
  });
});

describe("the beat's timer", () => {
  it("renews the heartbeat while the driver only awaits, and not after it stops", async () => {
    const forge = onForge(running());
    const r = await probe(
      forge,
      `const started = []; const cleared = [];
const { setInterval: set, clearInterval: clear } = globalThis;
globalThis.setInterval = (...args) => { const t = set(...args); started.push(t); return t; };
globalThis.clearInterval = (t) => { cleared.push(t); clear(t); };
const beat = startLedgerBeat("999", async () => 0, { beatMs: 20, tickMs: 5 });
const [timer] = started;
const first = heartbeat();
// One wait of the driver's own, however long: nothing in it asks for a beat.
let second;
await until("two beats", () => { const now = heartbeat(); if (now !== first && second === undefined) second = now; return second !== undefined && now !== second; });
await beat.stop();
console.log("CLEARED " + cleared.includes(timer));`,
    );
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("CLEARED true");
    expect(ledgerOn(forge).generation).toBe(3);
  }, 60_000);

  it("tries a beat that did not land again, and says once that it was missed and once that it landed", async () => {
    const forge = onForge(running());
    writeFileSync(join(forge.dir, "fail-patch"), "");
    const r = await probe(
      forge,
      `const beat = startLedgerBeat("999", async () => 0, { beatMs: 20, tickMs: 5, retryMs: 20 });
const tried = () => fs.readFileSync(forge + "/calls.log", "utf8").split("PATCH").length - 1;
await until("two refused beats", () => tried() >= 2);
fs.rmSync(forge + "/fail-patch");
await until("a beat that lands", () => heartbeat() !== ${JSON.stringify(OLD)});
await beat.stop();`,
    );
    expectSpawnExit(r, 0);
    expect(r.stderr.match(/heartbeat was not renewed/g)).toHaveLength(1);
    expect(r.stderr.match(/heartbeat is renewed again/g)).toHaveLength(1);
  }, 60_000);

  it("reports a beat the ledger no longer takes, and never calls it renewed", async () => {
    const forge = onForge(running({ state: "stopped", exit: 8 }));
    const r = await probe(
      forge,
      `const beat = startLedgerBeat("999", async () => 0, { beatMs: 20, tickMs: 5, retryMs: 20 });
const listed = () => fs.readFileSync(forge + "/calls.log", "utf8").split("/comments").length - 1;
await until("two refused beats", () => listed() >= 2);
await beat.stop();`,
    );
    expectSpawnExit(r, 0);
    expect(
      r.stderr.match(/not renewed \(the ledger says this driver stopped\)/g),
    ).toHaveLength(1);
    expect(r.stderr).not.toContain("is renewed again");
    expect(patches(forge)).toEqual([]);
  }, 60_000);

  it("lets a beat that shutdown overtakes finish, so stopping it never hangs", async () => {
    const forge = onForge(running());
    const r = await probe(
      forge,
      `const { beginShutdown } = await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/cleanup.ts"))});
pause("pause-patch");
const beat = startLedgerBeat("999", async () => 0, { beatMs: 20, tickMs: 5 });
await until("a beat in flight", () => fs.existsSync(forge + "/patch-waiting"));
beginShutdown();
resume("pause-patch");
let stopped = false;
void beat.stop().then(() => { stopped = true; });
await until("the beat's end", () => stopped);
console.log("ENDED"); process.exit(0);`,
    );
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("ENDED");
  }, 60_000);

  it("publishes the whole ledger for a driver whose first write did not land", async () => {
    const forge = fakeForge([], { login: "drive-bot" });
    const r = await probe(
      forge,
      `let published = 0;
const beat = startLedgerBeat("999", async () => { published++; return 0; }, { beatMs: 20, tickMs: 5, retryMs: 20 });
await until("a publication", () => published > 0);
await beat.stop();`,
    );
    expectSpawnExit(r, 0);
  }, 60_000);

  it("says when publishing that ledger does not land either", async () => {
    const forge = fakeForge([], { login: "drive-bot" });
    const r = await probe(
      forge,
      `let published = 0;
const beat = startLedgerBeat("999", async () => { published++; return 75; }, { beatMs: 20, tickMs: 5, retryMs: 20 });
await until("two publications", () => published > 1);
await beat.stop();`,
    );
    expectSpawnExit(r, 0);
    expect(r.stderr.match(/publishing it did not land/g)).toHaveLength(1);
  }, 60_000);

  it("leaves a write that waited too long for the beat's ledger lock unwritten, not failed outright", async () => {
    const forge = onForge(running());
    const r = await probe(
      forge,
      `const { withLedgerWriteLock } = await import(${module("state", "ledger-write-lock.ts")});
const { runDriveState } = await import(${module("state", "client.ts")});
await withLedgerWriteLock(await resolveStateDir(), "999", async () => {
  console.log("HANDOFF " + (await runDriveState(["handoff", "999"], { stderr: "inherit" })).code);
});`,
      { DRIVE_PR_LOCK_TIMEOUT: "0" },
    );
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("HANDOFF 75");
  }, 60_000);

  it("ends the drive when another clone has claimed it", async () => {
    const forge = onForge(
      running(),
      forgeComment(80, claimNow("clone-c", 3), "other-bot"),
    );
    const r = await probe(
      forge,
      `const beat = startLedgerBeat("999", async () => 0, { beatMs: 20, tickMs: 5 });
await until("the takeover", () => driverRuntime.displaced);
await beat.stop();
console.log("COMPROMISED " + driverRuntime.compromised);`,
    );
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("COMPROMISED PR #999 drive");
    expect(r.stderr).toContain("taken over:");
    expect(patches(forge)).toEqual([]);
  }, 60_000);
});

describe("every wait of a drive longer than a beat", () => {
  it("is one the timer runs through: the settlement beats from its start, on the production beat", async () => {
    // Started just past one beat ago, by a clock the probe moves itself.
    const forge = onForge(running());
    const r = await probe(
      forge,
      `const { setSystemTime } = await import("bun:test");
const ticks = [];
const real = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => { const t = real(fn, ms, ...rest); ticks.push({ fn, ms }); return t; };
const { ledgerSettlement } = await import(${module("driver", "ledger-settlement.ts")});
const settlement = ledgerSettlement("999", [{ dir: "held-lock" }]);
const [tick] = ticks;
const at = Date.now();
setSystemTime(new Date(at + ${LEDGER_BEAT_SECONDS * 1000 - 5_000})); tick.fn();
setSystemTime(new Date(at + ${LEDGER_BEAT_SECONDS * 1000 + 5_000})); tick.fn();
while (heartbeat() === ${JSON.stringify(OLD)}) await Bun.sleep(5);
// Written at the second tick's time: the first, a moment before a beat was due, sent none.
console.log("AFTER " + (Date.parse(heartbeat()) - at));
console.log("TICK " + tick.ms);
process.exit(0);`,
    );
    expectSpawnExit(r, 0);
    expect(Number(/AFTER (\d+)/.exec(r.stdout)?.[1])).toBeGreaterThanOrEqual(
      LEDGER_BEAT_SECONDS * 1000,
    );
    const tick = Number(/TICK (\d+)/.exec(r.stdout)?.[1]);
    // A beat may land a tick late and still leaves the window beats to spare.
    expect(LEDGER_BEAT_SECONDS * 1000 + tick).toBeLessThan(
      (LEDGER_BEAT_SECONDS * LEDGER_TAKEOVER_BEATS * 1000) / 2,
    );
  }, 60_000);

  it("is asynchronous: no module of the driver blocks its event loop", () => {
    const dir = join(SCRIPTS, "lib", "driver");
    const files = [
      join(SCRIPTS, "drive.ts"),
      ...readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts"))
        .map((name) => join(dir, name)),
    ];
    expect(files.length).toBeGreaterThan(50);
    const blocking =
      /\b(?:sleepSync|spawnSync|execSync|execFileSync)\s*\(|\bAtomics\.wait\s*\(/;
    expect(
      files.filter((file) => blocking.test(readFileSync(file, "utf8"))),
    ).toEqual([]);
  });
});

it("a ledger that declares a beat reads back with it, and one a driver retained with its reason", () => {
  const declared = running({
    beatSeconds: LEDGER_BEAT_SECONDS,
    heartbeat: isoFromMs(currentMs()),
  });
  expect(parseLedger(ledgerBody(declared))).toMatchObject({
    ledger: { driver: { beatSeconds: LEDGER_BEAT_SECONDS } },
  });
  const body = ledgerBody(running({ retained: "a pass may still act" }));
  expect(parseLedger(body)).toMatchObject({
    ledger: { driver: { state: "running", retained: "a pass may still act" } },
  });
  expect(body).toContain("kept its locks: a pass may still act");
});
