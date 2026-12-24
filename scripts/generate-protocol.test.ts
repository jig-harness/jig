import { afterAll, expect, test } from "bun:test";
import {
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
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";

const script = join(import.meta.dir, "generate-protocol.ts");
const packageJson = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
) as { scripts: Record<string, string> };
const tempRoots: string[] = [];

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

/** A checkout whose protocol package's generate script writes a mark and exits with `status`. */
function checkout(status: number): { cwd: string; mark: string } {
  const cwd = mkdtempSync(join(tmpdir(), "jig-generate-protocol-"));
  tempRoots.push(cwd);
  const protocol = join(cwd, "packages", "protocol");
  mkdirSync(protocol, { recursive: true });
  const mark = join(cwd, "generated");
  const body = `require("node:fs").writeFileSync(${JSON.stringify(mark)}, "yes"); process.exit(${status})`;
  writeFileSync(join(protocol, "generate.cjs"), body);
  writeFileSync(
    join(protocol, "package.json"),
    JSON.stringify({ scripts: { generate: "bun generate.cjs" } }),
  );
  return { cwd, mark };
}

function run(cwd: string, env: Record<string, string | undefined>) {
  return Bun.spawnSync([process.execPath, script], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("run alone, it runs the protocol's generate script and passes on its status", () => {
  const ok = checkout(0);
  const env = { ...process.env, JIG_PROTOCOL_PREPARED: undefined };
  expectSpawnExit(run(ok.cwd, env), 0);
  expect(readFileSync(ok.mark, "utf8")).toBe("yes");
  const failing = checkout(3);
  expectSpawnExit(run(failing.cwd, env), 3);
  expect(existsSync(failing.mark)).toBe(true);
});

test("after the gate runner prepared this checkout, it generates nothing", () => {
  const { cwd, mark } = checkout(0);
  const env = { ...process.env, JIG_PROTOCOL_PREPARED: realpathSync(cwd) };
  expectSpawnExit(run(cwd, env), 0);
  expect(existsSync(mark)).toBe(false);
});

test("a mark the run inherited for another checkout, or no checkout, does not stop it", () => {
  const other = checkout(0).cwd;
  for (const prepared of [realpathSync(other), "1"]) {
    const { cwd, mark } = checkout(0);
    expectSpawnExit(
      run(cwd, { ...process.env, JIG_PROTOCOL_PREPARED: prepared }),
      0,
    );
    expect(readFileSync(mark, "utf8")).toBe("yes");
  }
});

test("each standalone check that reads the generated protocol prepares it first", () => {
  expect(packageJson.scripts.generate).toBe("bun scripts/generate-protocol.ts");
  for (const check of ["typecheck", "deadcode", "audit", "build", "test"])
    expect(packageJson.scripts[check]).toStartWith("bun run generate && ");
});
