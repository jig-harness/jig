/** `tracker.ts claim`'s options, and where a person's `--override-blockers` is refused. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  claimOptions,
  normalizeClaimOptions,
  resolveClaimOptions,
} from "../../../../packages/harness/src/shared/pickup/claim-options.ts";

const NO_LAUNCH = {};
const parse = (args: string[], env: Record<string, string> = NO_LAUNCH) => {
  const rest = [...args];
  normalizeClaimOptions(rest);
  return claimOptions(new Set(rest), env);
};

describe("claimOptions", () => {
  it("reads each valued option, in either form", () => {
    expect(
      parse(["--override-blockers", "a reason with spaces"]),
    ).toMatchObject({ overrideBlockers: "a reason with spaces" });
    expect(parse(["--override-blockers=decided"])).toMatchObject({
      overrideBlockers: "decided",
    });
  });

  it("refuses a repeated valued option", () => {
    expect(() =>
      parse(["--override-blockers=a", "--override-blockers=b"]),
    ).toThrow("duplicate");
  });

  it("takes --override-blockers only in an interactive person's plain claim", () => {
    const reason = ["--override-blockers", "decided"];
    expect(parse(reason).overrideBlockers).toBe("decided");
    expect(() => parse(reason, { JIG_LAUNCH: "launch-1" })).toThrow(
      "JIG_LAUNCH",
    );
    expect(parse(reason, { JIG_LAUNCH: "  " }).overrideBlockers).toBe(
      "decided",
    );
    expect(() => parse([...reason, "--work-batch"])).toThrow("work-batch");
  });

  it("refuses a missing, empty or blank reason", () => {
    for (const args of [
      ["--override-blockers"],
      ["--override-blockers", ""],
      ["--override-blockers", "--work-batch"],
      ["--override-blockers", " \t "],
      ["--override-blockers= "],
    ])
      expect(() => parse(args)).toThrow(
        "--override-blockers requires a reason",
      );
  });

  it("refuses a reason that becomes empty when displayed", () => {
    expect(() => parse(["--override-blockers", "\u0007"])).toThrow(
      "--override-blockers requires a reason",
    );
  });
});

it("rejects non-regular and oversized reason files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-claim-options-"));
  try {
    const file = join(dir, "reason.txt");
    writeFileSync(file, "x".repeat(8193));
    await expect(
      resolveClaimOptions(
        new Set([`--override-blockers-file=${dir}`]),
        NO_LAUNCH,
      ),
    ).rejects.toThrow("regular file");
    await expect(
      resolveClaimOptions(
        new Set([`--override-blockers-file=${file}`]),
        NO_LAUNCH,
      ),
    ).rejects.toThrow("8192 bytes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
