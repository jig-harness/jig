/**
 * An OpenCode Go account's re-arm whose wrapper finds a usage window spent
 * (`launchCredential` in `lib/provider-launch.ts`): the stage does not start,
 * the exit is recorded as the wrapper's refusal before the stage, the
 * reservation goes back, the account is parked until the window's reset, and
 * the drive is not held for a person, so it is launched again once the park
 * lifts.
 */
import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { driveHold } from "../lib/actions/drive-hold.ts";
import { latestUsageRefusals } from "../lib/launch-keep.ts";
import { settleOwnDrives } from "../lib/tick-shared.ts";
import type { DrivenPr } from "../lib/types.ts";
import type { UsageLaunchResult } from "./usage-launch-child.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** PR #7's drive, re-armable on the facts the launch was made on. */
const DRIVE: DrivenPr = {
  number: 7,
  url: "",
  title: "",
  head: "h",
  class: "re-armable",
  why: "drive stopped 8",
  evidence: {
    generation: 1,
    exit: 8,
    heartbeat: "x",
    started: "2026-01-01T00:30:00.000Z",
    driverGone: true,
  },
};

it.skipIf(process.platform === "win32")(
  "starts nothing on a spent window, records the wrapper's refusal and gives the reservation back, and leaves the drive to be launched again",
  () => {
    const home = temp("usage-launch-");
    const scripts = temp("usage-launch-scripts-");
    const workspace = join(home, "workspace");
    mkdirSync(workspace);
    const credential = join(scripts, "credential.ts");
    writeFileSync(
      credential,
      `process.stdout.write(${JSON.stringify("sk-go-usage-launch-key\n")});\n`,
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, "usage-launch-child.ts"),
        credential,
        workspace,
        join(home, "accounts", "go"),
      ],
      { env: { ...process.env, HOME: home }, stderr: "pipe" },
    );
    expectSpawnExit(child, 0);
    const out: UsageLaunchResult = JSON.parse(
      child.stdout.toString().trim().split("\n").at(-1) ?? "",
    );
    expect(out.sent).toBe(1);
    expect(out.started).toBe(false);
    expect(out.settled).toBe(true);
    expect(out.reservedBefore).toBe(1);
    expect(out.reservedAfter).toBe(0);
    expect(out.ended?.state).toMatchObject({
      kind: "ended",
      exit: {
        beforeStage: true,
        wrapperRefused: "rate-limited",
        startup: "quota",
      },
    });
    expect(out.wallResetAt).toBe(out.reset);
    expect(out.walledBefore).toBe(true);
    expect(out.walledAfter).toBe(false);
    expect(child.stderr.toString()).not.toContain("sk-go-usage-launch-key");

    const ended = out.ended;
    if (ended === null) throw new Error("the launch recorded no exit");
    const [settled] = settleOwnDrives([DRIVE], [ended], new Map(), "h");
    expect(settled?.class).toBe("re-armable");
    expect(settled?.evidence.usageRefusal).toBeUndefined();
    expect(driveHold(DRIVE, [ended]).kind).toBe("none");
    expect([...latestUsageRefusals([ended])]).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "marks the exit wallUnrecorded when the park cannot be written, which closes the account until a person clears it",
  () => {
    const home = temp("usage-launch-unrecorded-");
    const scripts = temp("usage-launch-scripts-");
    const workspace = join(home, "workspace");
    mkdirSync(workspace);
    const credential = join(scripts, "credential.ts");
    writeFileSync(
      credential,
      `process.stdout.write(${JSON.stringify("sk-go-usage-launch-key\n")});\n`,
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, "usage-launch-child.ts"),
        credential,
        workspace,
        join(home, "accounts", "go"),
        "unrecorded",
      ],
      { env: { ...process.env, HOME: home }, stderr: "pipe" },
    );
    expectSpawnExit(child, 0);
    const out: UsageLaunchResult = JSON.parse(
      child.stdout.toString().trim().split("\n").at(-1) ?? "",
    );
    expect(out.started).toBe(false);
    // The exit says its wall could not be recorded, so the record holds the account until a person clears it.
    expect(out.exitUnrecorded).toBe(true);
    expect(out.ended?.state).toMatchObject({
      kind: "unknown",
      wallUnrecorded: true,
    });
    expect(out.wallResetAt).toBeNull();
    expect(out.closedUnrecorded).toBe(true);
    expect(child.stderr.toString()).toContain("its park could not be recorded");
  },
);
