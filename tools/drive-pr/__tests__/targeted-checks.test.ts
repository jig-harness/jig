/**
 * A drive's opt-in to the targeted local checks, piece by piece: the choice
 * (flag, else recorded, else off), the pass variable, the drive state and its
 * validation, the drive ledger's round trip and seeding, the driver's claim
 * and its listing, and the command line.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ExitError } from "../../../plugin/shared/cli.ts";
import {
  dispatchedFrom,
  launchOf,
  passLaunchEnv,
  TARGETED_CHECKS_VARIABLE,
  targetedChecksOptedIn,
} from "../../../plugin/shared/launched-session.ts";
import {
  diagLines,
  parseDiagText,
} from "../../../packages/harness/src/skills/drive-pr/lib/claim.ts";
import { parseDriverOptions } from "../../../packages/harness/src/skills/drive-pr/lib/driver/options.ts";
import {
  exportTargetedChecks,
  targetedChecksLine,
  targetedChoice,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/targeted-checks.ts";
import {
  ledgerFromState,
  parseLedger,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import {
  freshState,
  isUsableState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { state as runState } from "./drive-loop-harness.ts";
import { scratchClean, useDrivePrSuite } from "./drive-pr-harness.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

useDrivePrSuite();

const ACTOR = "wt-aaaaaaaaaaaaaaaa";
const ACCOUNT = {
  account: null,
  vendor: null,
  provenance: "test",
  reason: "none",
};

describe("the pass variable", () => {
  it("counts only the exact value 1", () => {
    expect(targetedChecksOptedIn({ [TARGETED_CHECKS_VARIABLE]: "1" })).toBe(
      true,
    );
    for (const value of ["", "0", "true", " 1", "1 ", "yes", undefined])
      expect(targetedChecksOptedIn({ [TARGETED_CHECKS_VARIABLE]: value })).toBe(
        false,
      );
    expect(targetedChecksOptedIn({})).toBe(false);
  });

  it("is no launch: the launch readers and the pass launch variables ignore it", () => {
    const env = { [TARGETED_CHECKS_VARIABLE]: "1" };
    expect(launchOf(env)).toBeNull();
    expect(dispatchedFrom(env)).toBeNull();
    expect(passLaunchEnv(env, "12", 3)).toEqual({
      JIG_LAUNCH: "drive-pr 12 driver 3",
    });
  });

  it("is set for an opt-in and removed otherwise, whatever the environment held", () => {
    const env: Record<string, string | undefined> = {
      [TARGETED_CHECKS_VARIABLE]: "1",
    };
    exportTargetedChecks(env, false);
    expect(TARGETED_CHECKS_VARIABLE in env).toBe(false);
    exportTargetedChecks(env, true);
    expect(env[TARGETED_CHECKS_VARIABLE]).toBe("1");
    env[TARGETED_CHECKS_VARIABLE] = "0";
    exportTargetedChecks(env, true);
    expect(env[TARGETED_CHECKS_VARIABLE]).toBe("1");
  });
});

describe("the choice", () => {
  it("is the flag, else what the drive recorded, else off", () => {
    expect(targetedChoice("on", {})).toEqual({ on: true, source: "flag" });
    expect(targetedChoice("off", { targetedChecks: true })).toEqual({
      on: false,
      source: "flag",
    });
    expect(targetedChoice(undefined, { targetedChecks: true })).toEqual({
      on: true,
      source: "recorded",
    });
    expect(targetedChoice(undefined, {})).toEqual({
      on: false,
      source: "off",
    });
    expect(targetedChoice(undefined, { targetedChecks: false })).toEqual({
      on: false,
      source: "off",
    });
  });

  it("is named in one driver log line with its source", () => {
    expect(targetedChecksLine(targetedChoice("on", {}), "on")).toContain(
      "on (--targeted-checks)",
    );
    expect(
      targetedChecksLine(
        targetedChoice("off", { targetedChecks: true }),
        "off",
      ),
    ).toContain("off (--no-targeted-checks)");
    expect(
      targetedChecksLine(
        targetedChoice(undefined, { targetedChecks: true }),
        undefined,
      ),
    ).toContain("on (recorded with the drive)");
    expect(
      targetedChecksLine(targetedChoice(undefined, {}), undefined),
    ).toContain("off (not asked for)");
  });
});

describe("the driver's flags", () => {
  const parse = (...flags: string[]) =>
    parseDriverOptions(["999", ...flags, "--", "claude"]);

  it("reads each flag, and neither as no word", () => {
    expect(parse("--targeted-checks").targetedChecks).toBe("on");
    expect(parse("--no-targeted-checks").targetedChecks).toBe("off");
    expect(parse().targetedChecks).toBeUndefined();
    expect(parse("--targeted-checks", "--targeted-checks").targetedChecks).toBe(
      "on",
    );
  });

  it("refuses both at once as a usage error", () => {
    for (const flags of [
      ["--targeted-checks", "--no-targeted-checks"],
      ["--no-targeted-checks", "--targeted-checks"],
    ]) {
      try {
        parse(...flags);
        throw new Error("parsed");
      } catch (error) {
        expect(error).toBeInstanceOf(ExitError);
        expect((error as ExitError).code).toBe(2);
      }
    }
  });
});

describe("the drive state", () => {
  it("reads without the field, and with a boolean; a malformed value is not a usable state", () => {
    const fresh = freshState(999);
    expect(isUsableState(fresh, 999)).toBe(true);
    expect(isUsableState({ ...fresh, targetedChecks: true }, 999)).toBe(true);
    expect(isUsableState({ ...fresh, targetedChecks: false }, 999)).toBe(true);
    for (const bad of ["yes", 1, null, {}])
      expect(isUsableState({ ...fresh, targetedChecks: bad }, 999)).toBe(false);
  });

  it("is written and withdrawn by drive-state.ts set-targeted-checks, and refuses another word", async () => {
    const stateDir = scopedStateDir(
      mkdtempSync(join(tmpdir(), "targeted-checks-state-")),
      scratchClean.dir,
    );
    const on = await runState(stateDir, [
      "set-targeted-checks",
      "999",
      "--set",
      "on",
    ]);
    expectSpawnExit(on, 0);
    expect(on.stdout.trim()).toBe("on");
    const got = await runState(stateDir, ["get", "999"]);
    expect(JSON.parse(got.stdout).targetedChecks).toBe(true);
    const off = await runState(stateDir, [
      "set-targeted-checks",
      "999",
      "--set",
      "off",
    ]);
    expectSpawnExit(off, 0);
    const after = await runState(stateDir, ["get", "999"]);
    expect("targetedChecks" in JSON.parse(after.stdout)).toBe(false);
    const bad = await runState(stateDir, [
      "set-targeted-checks",
      "999",
      "--set",
      "maybe",
    ]);
    expectSpawnExit(bad, 2);
  }, 60_000);
});

describe("the drive ledger", () => {
  const writer = {
    generation: 2,
    driver: {
      actor: ACTOR,
      clone: "clone-a",
      heartbeat: "2026-10-01T11:00:00.000Z",
      state: "running" as const,
    },
    narrative: [],
    claims: [],
  };

  it("carries the opt-in through render, parse and seeding into a fresh state, at the ledger version it already had", () => {
    const plain = ledgerFromState(freshState(999), writer);
    expect("targetedChecks" in plain).toBe(false);
    const l = ledgerFromState(
      { ...freshState(999), targetedChecks: true },
      writer,
    );
    expect(l.targetedChecks).toBe(true);
    expect(l.ledgerVersion).toBe(plain.ledgerVersion);
    const rendered = renderLedger(l);
    if ("error" in rendered) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    if (parsed?.kind !== "ledger") throw new Error("not a ledger");
    expect(parsed.ledger.targetedChecks).toBe(true);
    const seeded = seedFromLedger(freshState(999), parsed.ledger);
    if ("error" in seeded) throw new Error(seeded.error);
    expect(seeded.state.targetedChecks).toBe(true);
  });

  it("takes the ledger's word on a state that holds its own: an absent field is off", () => {
    const local = { ...freshState(999), targetedChecks: true };
    const seeded = seedFromLedger(
      local,
      ledgerFromState(freshState(999), writer),
    );
    if ("error" in seeded) throw new Error(seeded.error);
    expect("targetedChecks" in seeded.state).toBe(false);
  });

  it("refuses a ledger whose field is not a boolean, and reads one without it", () => {
    const l = ledgerFromState(freshState(999), writer);
    const rendered = renderLedger({ ...l, targetedChecks: "yes" as never });
    if ("error" in rendered) throw new Error(rendered.error);
    expect(parseLedger(rendered.body)?.kind).toBe("malformed");
    const clean = renderLedger(l);
    if ("error" in clean) throw new Error(clean.error);
    expect(parseLedger(clean.body)?.kind).toBe("ledger");
  });
});

describe("the driver's claim", () => {
  const claim = (extra: object) =>
    JSON.stringify({
      pr: "42",
      worktree: "/w",
      log: "/l",
      started: "2026-10-01T10:00:00.000Z",
      account: ACCOUNT,
      ...extra,
    });

  it("parses the choice, and reads a claim without it or with another type as unknown", () => {
    expect(parseDiagText(claim({ targetedChecks: true }))?.targetedChecks).toBe(
      true,
    );
    expect(
      parseDiagText(claim({ targetedChecks: false }))?.targetedChecks,
    ).toBe(false);
    const older = parseDiagText(claim({}));
    expect(older).not.toBeNull();
    expect(older && "targetedChecks" in older).toBe(false);
    const odd = parseDiagText(claim({ targetedChecks: "yes" }));
    expect(odd).not.toBeNull();
    expect(odd && "targetedChecks" in odd).toBe(false);
  });

  it("lists the choice on the drive's line, and says unknown for an older claim", () => {
    const line = (extra: object) =>
      diagLines(parseDiagText(claim(extra)) ?? (null as never)).find((l) =>
        l.includes("targeted-checks opt-in:"),
      );
    expect(line({ targetedChecks: true })).toBe(
      "    targeted-checks opt-in: on",
    );
    expect(line({ targetedChecks: false })).toBe(
      "    targeted-checks opt-in: off",
    );
    expect(line({})).toBe(
      "    targeted-checks opt-in: unknown (the claim records none)",
    );
  });
});
