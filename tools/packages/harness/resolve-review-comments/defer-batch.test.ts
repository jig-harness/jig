/**
 * defer-batch.test.ts — fail-closed CLI probes for the deferral entry point.
 *
 * The command boundary is lib/defer-batch-command.ts; these spawn the entry
 * script and assert its refusal paths — usage (exit 2) and missing credential
 * (exit 1) — neither of which may reach the network. Successful runs of the
 * same script, against a fake tracker, are in drive-deferral.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const SCRIPT = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/resolve-review-comments/defer-batch.ts",
);

describe("defer-batch.ts CLI refusals", () => {
  const fullArgs = [
    "123",
    "chore",
    "--thread-url",
    "https://github.com/example/project/pull/123#discussion_r1",
    "--reason",
    "out of scope here",
    "--severity",
    "unknown",
    "--category",
    "unknown",
    "--originating",
    "ENG-101",
  ];

  it("exits 2 with usage when called bare", () => {
    const r = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      input: "",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage:");
  });

  it("exits 2 when the stdin finding is empty", () => {
    const r = spawnSync(process.execPath, [SCRIPT, ...fullArgs], {
      encoding: "utf8",
      input: "",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("stdin");
  });

  it("exits 1 before any network call when no credential is set — empty counts as unset", () => {
    const r = spawnSync(process.execPath, [SCRIPT, ...fullArgs], {
      encoding: "utf8",
      input: "the reviewer finding text",
      env: { ...process.env, LINEAR_API_TOKEN: "", LINEAR_API_KEY: "" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("LINEAR_API_TOKEN");
  });
});
