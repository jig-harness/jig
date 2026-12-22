/**
 * drive-pr suite: every pass the driver spawns, review and repair alike,
 * states in its prompt the deadline the driver enforces on that spawn, after
 * the wall-clock cap's cut, as a duration and an end time in UTC, and says it
 * is a backstop, not a budget. The line follows the skill's invocation and
 * the pass role, which stay as they were; a person's own command and a spawn
 * without a deadline are left alone.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { PASS_GUARD_ENV } from "../../../plugin/shared/drive-pass-guard.ts";
import {
  type CircuitLimits,
  passDeadlineUnderCap,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/circuit-breaker.ts";
import {
  prepareRoundPass,
  runRoundPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-round.ts";
import { runRepairPass } from "../../../packages/harness/src/skills/drive-pr/lib/driver/repair.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import {
  PASS_ROLE_OPENING,
  PASS_VENDORS,
  passCommand,
  passPrompt,
  withPassDeadline,
} from "../../../packages/harness/src/skills/drive-pr/lib/pass-command.ts";

const NOW = "2026-12-12T18:00:00.000Z";
const NOW_MS = parseMs(NOW);
const BACKSTOP = "a backstop against a stuck session, not a budget";
/** A pass deadline no default uses: 1 hour 12 minutes 1 second. */
const DEADLINE_SEC = 4321;

/** The scratch directories the fake passes wrote to, removed after each test. */
const scratch: string[] = [];

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => {
  setSystemTime();
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A drive first driven `hoursAgo` hours ago under a wall-clock cap of `cap` hours. */
const limits = (hoursAgo: number, cap: number): CircuitLimits => ({
  pr: "7",
  maxTotal: { value: 8, source: "default" },
  raised: 0,
  ceiling: 8,
  wallClock: { value: cap, source: "default" },
  raisedHours: 0,
  firstDrivenAt: isoFromMs(NOW_MS - hoursAgo * 3_600_000),
  block: 10,
});

/** The deadline line of `prompt`: its line after the first. */
function deadlineOf(prompt: string): string {
  const lines = prompt.split("\n");
  expect(lines).toHaveLength(2);
  return lines[1] as string;
}

describe("the documented pass prompt's deadline line", () => {
  for (const vendor of PASS_VENDORS) {
    it(`${vendor}: states the deadline, its end time and that it is a backstop, after the unchanged invocation`, () => {
      const command = passCommand(vendor, 7);
      const argv = withPassDeadline(command, DEADLINE_SEC, NOW_MS);
      expect(argv.slice(0, -1)).toEqual(command.slice(0, -1));
      const prompt = argv.at(-1) as string;
      expect(prompt.startsWith(`${passPrompt(vendor, 7)}\n`)).toBe(true);
      const line = deadlineOf(prompt);
      expect(line).toContain("1 hour 12 minutes 1 second");
      expect(line).toContain(`(${DEADLINE_SEC} seconds)`);
      expect(line).toContain("until 2026-12-12T19:12:01.000Z (UTC)");
      expect(line).toContain(BACKSTOP);
    });
  }

  it("leaves a spawn without a deadline, and a person's own command, unchanged", () => {
    const command = passCommand("claude", 7);
    expect(withPassDeadline(command, undefined, NOW_MS)).toEqual(command);
    expect(withPassDeadline(command, 0, NOW_MS)).toEqual(command);
    const own = ["my-agent", "--run", "review pull request 7"];
    expect(withPassDeadline(own, DEADLINE_SEC, NOW_MS)).toEqual(own);
  });
});

/** A fake pass that writes the arguments it was started with to a file; returns the command and that file. */
function recordingPass(): { argv: string[]; out: string } {
  const out = join(mkdtempSync(join(tmpdir(), "pass-deadline-")), "argv.json");
  scratch.push(dirname(out));
  return {
    argv: [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv))`,
      `/jig:drive-pr --bots-only 7 ${PASS_ROLE_OPENING}7, and the rest of the role.`,
    ],
    out,
  };
}

/** The prompt the fake pass received: the argument that carries the pass role. */
function receivedPrompt(out: string): string {
  const argv = JSON.parse(readFileSync(out, "utf8")) as string[];
  const prompt = argv.find((word) => word.includes(PASS_ROLE_OPENING));
  expect(prompt).toBeDefined();
  return prompt as string;
}

describe("a pass the driver spawns", () => {
  it("states the shorter deadline when the wall-clock cap leaves less than the pass deadline", async () => {
    // Half an hour driven of a one-hour cap: 1800 seconds left, under 5400.
    const deadlineSec = passDeadlineUnderCap(limits(0.5, 1), 5400);
    expect(deadlineSec).toBe(1800);
    const pass = recordingPass();
    const prepared = prepareRoundPass(pass.argv, { timeoutSec: deadlineSec });
    const result = await runRoundPass(
      prepared,
      { round: 1 },
      { timeoutSec: deadlineSec },
    );
    expect(result.code).toBe(0);
    const line = deadlineOf(receivedPrompt(pass.out));
    expect(line).toContain("30 minutes (1800 seconds)");
    expect(line).toContain("until 2026-12-12T18:30:00.000Z (UTC)");
    expect(line).not.toContain("5400");
    expect(line).toContain(BACKSTOP);
  });

  it("states a repair pass's deadline the same way", async () => {
    const pass = recordingPass();
    const round = driverRuntime.passRound;
    driverRuntime.passRound = 3;
    try {
      const dispatch = await runRepairPass(
        pass.argv,
        [],
        "ci-repair",
        "gates",
        async () => "clear",
        {},
        () => passDeadlineUnderCap(limits(0, 2), DEADLINE_SEC),
      );
      expect(dispatch.dispatched).toBe(true);
    } finally {
      driverRuntime.passRound = round;
    }
    const line = deadlineOf(receivedPrompt(pass.out));
    expect(line).toContain(`(${DEADLINE_SEC} seconds)`);
    expect(line).toContain("until 2026-12-12T19:12:01.000Z (UTC)");
    expect(line).toContain(BACKSTOP);
  });

  it.skipIf(
    skipsOnWindows(
      "powershell",
      "process-boundary PATH shims use POSIX shell wrappers; native Windows .cmd wrappers cannot forward multiline arguments safely",
    ),
  )(
    "installs the pass-guard shims at prepare time and spawns the pass with that exact environment",
    async () => {
      // The shim installation probes git synchronously, so the driver prepares
      // the pass BEFORE its final mailbox/claim checkpoint and spawns with
      // what the preparation installed. The pass must therefore see the very
      // shim directory `prepareRoundPass` created — a second install inside
      // `runRoundPass` would be those probes sitting between the checkpoint
      // and the spawn again, the gap the split exists to close.
      const out = join(
        mkdtempSync(join(tmpdir(), "pass-prepare-")),
        "env.json",
      );
      scratch.push(dirname(out));
      const argv = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({shimDir: process.env.JIG_DRIVE_PASS_SHIM_DIR ?? null, pathHead: (process.env.PATH ?? "").split(":")[0] ?? ""}))`,
        "a pass prompt for 7",
      ];
      const env = { ...process.env, [PASS_GUARD_ENV]: "1" };
      const prepared = prepareRoundPass(argv, { env });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;
      expect(prepared.installed.shimDir).not.toBeNull();
      const result = await runRoundPass(prepared, { round: 1 }, { env });
      expect(result.code).toBe(0);
      const seen = JSON.parse(readFileSync(out, "utf8")) as {
        shimDir: string | null;
        pathHead: string;
      };
      expect(seen.shimDir).toBe(prepared.installed.shimDir);
      expect(seen.pathHead).toBe(prepared.installed.shimDir ?? "");
    },
  );
});
