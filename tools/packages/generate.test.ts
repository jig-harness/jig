import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const protocol = join(import.meta.dirname, "..", "..", "packages", "protocol");
let scratch: string;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-generate-")));
  for (const sub of ["scripts", "schema"])
    cpSync(join(protocol, sub), join(scratch, sub), { recursive: true });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const generate = () =>
  expectSpawnExit(
    Bun.spawnSync([process.execPath, join(scratch, "scripts", "generate.ts")], {
      cwd: scratch,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    }),
    0,
    "generate",
  );

test("the generator removes a file it no longer produces and keeps another run's temporary file", () => {
  const dir = join(scratch, "generated");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "old-name.ts"), "export const stale = 1;\n");
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "x.ts"), "");
  writeFileSync(join(dir, "messages.ts.99999.tmp"), "half");
  generate();
  expect(existsSync(join(dir, "old-name.ts"))).toBe(false);
  expect(existsSync(join(dir, "nested"))).toBe(false);
  expect(existsSync(join(dir, "messages.ts.99999.tmp"))).toBe(true);
  expect(readFileSync(join(dir, "messages.ts"), "utf8")).toContain(
    "PROTOCOL_VERSION",
  );
});
