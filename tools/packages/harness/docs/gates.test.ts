/**
 * A gate run through the pass's runner: a gate stopped before it finished is
 * unchecked, whatever its captured output already reported.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  readFrontmatterOutput,
  runGate,
} from "../../../../packages/harness/src/skills/docs/lib/gates.ts";
import { temporary } from "./helpers.ts";

const fixture = (name: string): string[] => [
  process.execPath,
  join(import.meta.dir, "fixtures", "gates", `${name}-gate.ts`),
];

describe("a gate stopped for its output", () => {
  test("is failed, not a scan with findings", async () => {
    const result = await runGate(
      {
        name: "frontmatter",
        script: "noisy",
        args: [],
        env: {},
        read: readFrontmatterOutput,
      },
      temporary(),
      { argv: fixture("noisy"), maxBufferBytes: 64 * 1024 },
    );
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("output buffer");
  });
});

describe("a gate killed by a signal", () => {
  test("is failed, not a scan with findings", async () => {
    const result = await runGate(
      {
        name: "frontmatter",
        script: "killed",
        args: [],
        env: {},
        read: readFrontmatterOutput,
      },
      temporary(),
      { argv: fixture("killed") },
    );
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("SIGKILL");
  });
});
