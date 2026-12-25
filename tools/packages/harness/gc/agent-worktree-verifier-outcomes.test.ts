/**
 * Content-proof outcomes for ignored files: preserved, rejected, changed,
 * unavailable on another platform, and absent from the declaration.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  cleanupFixtures,
  gc,
  idle,
  line,
  recordingVerifier,
  setup,
} from "./agent-worktree-fixture.ts";

afterAll(cleanupFixtures);

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("worktrees the agent tool made", () => {
  test.skipIf(process.platform !== "linux")(
    "a verified file is preserved, since a removal cannot exclude writers, and other files stay protected",
    () => {
      const f = setup(undefined, true);
      writeFakeProgram(
        f.verifier,
        `#!${process.execPath}\nprocess.exit(await Bun.file(process.argv.at(-1)).text() === "generated" ? 0 : 1);\n`,
      );
      mkdirSync(join(f.tree, "output"));
      writeFileSync(join(f.tree, "output/generated"), "generated");
      idle(f);
      const preserved = line(gc(f, []));
      expect(preserved.outcome).toBe("finding");
      expect(preserved.reason).toContain(
        "verified file output/generated is preserved",
      );
      expect(preserved.reason).toContain("cannot exclude writers");
      expect(preserved.details).toMatchObject({
        setAside: [{ path: "output/generated", rule: "verified-file" }],
        verifiedFiles: [{ path: "output/generated", outcome: "verified" }],
      });
      writeFileSync(join(f.tree, "output/note"), "local data");
      idle(f);
      expect(line(gc(f, ["--collect"])).outcome).toBe("finding");
      expect(existsSync(join(f.tree, "output/generated"))).toBe(true);
      expect(readFileSync(join(f.tree, "output/generated"), "utf8")).toBe(
        "generated",
      );
    },
    60_000,
  );

  test("on non-Linux platforms, a protected verifier is unavailable and keeps the worktree", () => {
    const f = setup(["output"], true);
    const ran = join(f.root, "non-linux-verifier-ran");
    recordingVerifier(f.verifier, ran);
    mkdirSync(join(f.tree, "output"));
    writeFileSync(join(f.tree, "output/generated"), "generated");
    idle(f);
    const kept = line(gc(f, ["--collect"], "darwin"));
    expect(kept).toMatchObject({
      outcome: "finding",
      reason: expect.stringContaining(
        "ignored file output/generated failed content proof: unavailable",
      ),
      details: {
        verifiedFiles: [{ path: "output/generated", outcome: "unavailable" }],
      },
    });
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(f.tree)).toBe(true);
    expect(readFileSync(join(f.tree, "output/generated"), "utf8")).toBe(
      "generated",
    );
    // On Linux, the same protected verifier runs, proving only the platform
    // boundary refused it above.
    if (process.platform === "linux") {
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "verified" }],
        },
      });
      expect(existsSync(ran)).toBe(true);
    }
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "report keeps a rejected file, verifier error, or non-regular replacement",
    () => {
      const f = setup(undefined, true);
      mkdirSync(join(f.tree, "output"));
      const candidate = join(f.tree, "output/generated");
      writeFileSync(candidate, "locally authored");
      const kept = (outcome: string) => {
        idle(f);
        expect(line(gc(f, []))).toMatchObject({
          outcome: "finding",
          details: { verifiedFiles: [{ path: "output/generated", outcome }] },
        });
      };
      writeFakeProgram(f.verifier, "#!/bin/sh\nexit 1\n");
      kept("rejected");
      writeFakeProgram(f.verifier, "#!/bin/sh\nexit 2\n");
      kept("verifier-error");
      rmSync(candidate);
      mkdirSync(candidate);
      kept("not-a-regular-file");
      rmSync(candidate, { recursive: true });
      symlinkSync(join(f.tree, "change.txt"), candidate);
      kept("not-a-regular-file");
    },
    60_000,
  );

  test.skipIf(process.platform !== "linux")(
    "report keeps a file that changes while its earlier bytes are being verified",
    () => {
      const f = setup(undefined, true);
      mkdirSync(join(f.tree, "output"));
      const candidate = join(f.tree, "output/generated");
      writeFileSync(candidate, "generated");
      writeFakeProgram(
        f.verifier,
        `#!${process.execPath}
const content = await Bun.file(process.argv.at(-1)).text();
await Bun.write(${JSON.stringify(candidate)}, "new local data");
process.exit(content === "generated" ? 0 : 1);
`,
      );
      idle(f);
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "changed" }],
        },
      });
      expect(readFileSync(candidate, "utf8")).toBe("new local data");
    },
    60_000,
  );

  test("a covered file absent at every check keeps the worktree, since it can appear before the removal", () => {
    const f = setup(["output"], true);
    writeFakeProgram(f.verifier, "#!/bin/sh\nexit 0\n");
    mkdirSync(join(f.tree, "output"));
    idle(f);
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("finding");
    expect(kept.reason).toContain("the declaration covers output/generated");
    expect(kept.reason).toContain("cannot exclude writers");
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);
});
