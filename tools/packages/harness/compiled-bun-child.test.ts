// Scope: shared code that starts its own executable as Bun works inside a
// compiled program: the hook supervisor, the inline probe and the source-state
// check, and the hook itself never sees the variable that made the program
// behave as Bun.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const SHARED = join(ROOT, "plugin", "shared");

const PROBE = `
import { superviseHook } from ${JSON.stringify(join(ROOT, "packages/harness/src/shared/worktree-hooks.ts"))};
import { runInlineProbe } from ${JSON.stringify(join(SHARED, "drive", "proc.ts"))};
import { sourceDatabaseRefusal } from ${JSON.stringify(join(SHARED, "records", "source.ts"))};
const [worktree, hook] = process.argv.slice(2);
const hooked = superviseHook(worktree, hook, 20000);
const probed = await runInlineProbe("console.log(JSON.stringify(1 + 1))", [], {});
console.log(JSON.stringify({
  hook: { status: hooked.status, lines: hooked.lines },
  probe: { code: probed.code, stdout: probed.stdout.trim(), stderr: probed.stderr },
  refusal: sourceDatabaseRefusal("/nowhere/jig.db"),
}));
`;

describe.skipIf(
  skipsOnWindows("file-system", "the hook is a POSIX shell script"),
)("shared code in a compiled program", () => {
  let scratch: string;
  let program: string;
  let worktree: string;
  let hook: string;

  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-compiled-")));
    const source = join(scratch, "probe.ts");
    writeFileSync(source, PROBE);
    program = join(scratch, "probe");
    const built = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        source,
        "--outfile",
        program,
      ],
      { cwd: scratch, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(built, 0, "compiling the probe");
    worktree = join(scratch, "worktree");
    mkdirSync(worktree);
    hook = join(scratch, "hook.sh");
    writeFileSync(
      hook,
      '#!/bin/sh\necho "seen:$(printenv BUN_BE_BUN || echo unset)"\n',
    );
    chmodSync(hook, 0o755);
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("the supervisor, the probe and the source check run, and the hook never sees BUN_BE_BUN", async () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("BUN_") && key !== "NODE_OPTIONS",
      ),
    ) as Record<string, string>;
    const child = Bun.spawn([program, worktree, hook], {
      cwd: scratch,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit(
      { exitCode: await child.exited, stdout: out, stderr: err },
      0,
    );
    const result = JSON.parse(out);
    expect(result.hook).toEqual({ status: 0, lines: ["seen:unset"] });
    expect(result.probe).toEqual({ code: 0, stdout: "2", stderr: "" });
    expect(result.refusal).toBeNull();
  });
});
