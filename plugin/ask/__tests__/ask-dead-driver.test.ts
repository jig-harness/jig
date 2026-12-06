/**
 * `jig ask` on a drive whose ledger still says `running` but whose driver
 * this host shows gone: it reads as stopped (its driver died), with a
 * person's act, never as a wait, inside the lease window as past it. One
 * whose driver still runs reads as running.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { stoppedLedger } from "../../dispatch/__tests__/fixtures.ts";
import { ledgerBody } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { writeDriverRecord } from "../../skills/drive-pr/scripts/lib/ledger-stop.ts";
import { hostLabel } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import type { AskAnswer } from "../lib/answer.ts";
import {
  type AskWorld,
  askWorld,
  comment,
  pullDoc,
  REPO,
} from "./ask-fixtures.ts";

const CLONE = "0123456789abcdef";
const STARTED = "2026-12-05T08:00:00.000Z";

let w: AskWorld | null = null;
let sleeper: Bun.Subprocess | null = null;
afterEach(async () => {
  sleeper?.kill("SIGKILL");
  if (sleeper !== null) await sleeper.exited;
  sleeper = null;
  w?.close();
  w = null;
});

/** A pid no process holds any more. */
async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
  return child.pid;
}

/** PR #7's ledger running in a clone on this host, its heartbeat `ageMs` old, and this host's record of its driver's run, which released its locks under `pid`. */
function world(ageMs: number, pid: number): AskWorld {
  w = askWorld();
  w.api("user", { login: "drive-bot" });
  w.api(`repos/${REPO}/pulls/7`, pullDoc(7));
  w.api(`repos/${REPO}/issues/7/comments`, [
    comment(
      701,
      ledgerBody(
        stoppedLedger(7, undefined, {
          driver: {
            actor: "wt-0123456789abcdef",
            clone: `${CLONE}@${hostLabel()}`,
            heartbeat: isoFromMs(currentMs() - ageMs),
            state: "running",
            started: STARTED,
          },
        }),
      ),
    ),
  ]);
  const script = join(w.root, "drives.ts");
  writeFileSync(
    script,
    `console.log(${JSON.stringify(JSON.stringify({ rows: [] }))});`,
  );
  w.env.JIG_ASK_DRIVES_SCRIPT = script;
  const drives = join(w.root, "drive-state");
  w.env.DRIVE_PR_STATE_DIR = drives;
  const stateDir = join(drives, CLONE);
  mkdirSync(stateDir, { recursive: true });
  writeDriverRecord(stateDir, "7", {
    worktree: join(w.root, "tree-7"),
    started: STARTED,
    pid,
    host: hostname(),
    released: true,
  });
  return w;
}

async function ask(world: AskWorld): Promise<AskAnswer> {
  const r = await world.ask([`drive@${REPO}#7`, "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as AskAnswer;
}

describe("jig ask and a running ledger whose driver this host shows gone", () => {
  for (const [when, ageMs] of [
    ["inside the lease window", 60_000],
    ["past the lease window", 6 * 3_600_000],
  ] as const)
    it(`reads it as stopped, its driver died, with a person's act ${when}`, async () => {
      const a = await ask(world(ageMs, await deadPid()));
      expect(a.state).toBe("stopped");
      expect(a.stateDetail).toContain("its driver died");
      expect(a.stateDetail).toContain("no longer runs");
      expect(a.holder).toBe("none");
      expect(a.waitsOn).not.toHaveProperty("waiting");
      expect(a.waitsOn).toMatchObject({
        person: "re-arm",
        why: expect.stringContaining(`jig send drive@${REPO}#7 rearm`),
      });
    });

  it("reads it as running while its driver's pid still runs", async () => {
    sleeper = Bun.spawn(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    const a = await ask(world(60_000, sleeper.pid));
    expect(a.state).toBe("running");
    expect(a.stateDetail).not.toContain("its driver died");
    expect(a.waitsOn).not.toMatchObject({ person: "re-arm" });
  });
});
