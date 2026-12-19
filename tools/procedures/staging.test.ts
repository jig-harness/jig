/**
 * What a check is handed: files checked as they were staged, read-only and
 * removed afterwards.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { sha256 } from "./canonical.ts";
import type { StagedFile } from "./contract.ts";
import {
  openStage,
  scopedStagePrefix,
  STAGE_SCOPE_ENV,
  stageCopies,
  stageFiles,
  stagePrefix,
} from "./staging.ts";

const scratch = mkdtempSync(join(tmpdir(), "staging-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const file = (path: string, text = path): StagedFile => {
  const bytes = new TextEncoder().encode(text);
  return { path, bytes, sha256: sha256(bytes) };
};
const modeOf = (path: string) => statSync(path).mode & 0o777;

/** The directory a child process's `openStage` made, with `env` over the test process's. */
function stageDirectory(env: Record<string, string | undefined>): string {
  const source = `
    import { openStage } from ${JSON.stringify(join(import.meta.dir, "staging.ts"))};
    const stage = openStage();
    if (!stage.ok) throw new Error(stage.failure.reason);
    console.log(stage.value.directory);
    stage.value.remove();`;
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...env }))
    if (value !== undefined) childEnv[key] = value;
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, "-e", source],
    { env: childEnv, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  return stdout.toString().trim();
}

// Its files' permission bits are part of the promise, and Windows has none.
describe.skipIf(process.platform === "win32")("a stage", () => {
  test("is a new directory of the owner's alone, named after nothing on the host, and is removed whole", () => {
    const stage = openStage();
    if (!stage.ok) throw new Error(stage.failure.reason);
    const { directory } = stage.value;
    expect(modeOf(directory)).toBe(0o700);
    expect(relative(homedir(), directory)).toStartWith("..");
    const other = openStage();
    if (!other.ok) throw new Error(other.failure.reason);
    expect(other.value.directory).not.toBe(directory);
    other.value.remove();
    expect(stageFiles(join(directory, "case"), [file("a/b/c.json")]).ok).toBe(
      true,
    );
    stage.value.remove();
    expect(existsSync(directory)).toBe(false);
    stage.value.remove();
  });

  test("is where no variable of its caller's says, since a check can read its path", () => {
    const named = join(scratch, "a-host-name");
    mkdirSync(named);
    const source = `
      import { openStage } from ${JSON.stringify(join(import.meta.dir, "staging.ts"))};
      const stage = openStage();
      if (!stage.ok) throw new Error(stage.failure.reason);
      console.log(stage.value.directory);
      stage.value.remove();`;
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      [process.execPath, "-e", source],
      {
        env: { ...process.env, TMPDIR: named },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    expect(stdout.toString()).toMatch(/^\/tmp\/jig-check-\w+\n$/);
  });

  test("names a test's stages by an opaque digest of its scope, and ignores a scope that is not one", () => {
    const stageName = (directory: string) =>
      /^\/tmp\/jig-check-(?:\w{6}|[0-9a-f]{32}|[0-9a-f]{16}_(?:\w{6}|[0-9a-f]{32}))$/.test(
        directory,
      );
    const chosen = "customera1234567";
    const first = stageDirectory({
      NODE_ENV: "test",
      [STAGE_SCOPE_ENV]: chosen,
    });
    expect(first).not.toContain("customer");
    expect(first.startsWith(scopedStagePrefix(chosen))).toBe(true);
    expect(stageName(first)).toBe(true);
    expect(scopedStagePrefix(chosen)).toMatch(
      /^\/tmp\/jig-check-[0-9a-f]{16}_$/,
    );
    expect(scopedStagePrefix(chosen)).toBe(scopedStagePrefix(chosen));
    expect(scopedStagePrefix("0123456789abcdef")).not.toBe(
      scopedStagePrefix(chosen),
    );
    expect(scopedStagePrefix("../a-host-name")).toBe(stagePrefix());
  });

  test("leaves a scope from the environment out of a production launch's stages", () => {
    const directory = stageDirectory({
      NODE_ENV: undefined,
      [STAGE_SCOPE_ENV]: "customera1234567",
    });
    expect(directory).toMatch(/^\/tmp\/jig-check-(?:\w{6}|[0-9a-f]{32})$/);
  });

  test("writes each file read-only, with exactly the bytes given", () => {
    const into = join(scratch, "files");
    const staged = stageFiles(into, [
      file("check.ts", "export {};\n"),
      file("lib/data.bin", "\u0000ÿ"),
    ]);
    expect(staged).toEqual({ ok: true, value: undefined });
    expect(readFileSync(join(into, "check.ts"), "utf8")).toBe("export {};\n");
    expect(readFileSync(join(into, "lib/data.bin"), "utf8")).toBe("\u0000ÿ");
    expect(modeOf(join(into, "check.ts"))).toBe(0o444);
    expect(modeOf(join(into, "lib/data.bin"))).toBe(0o444);
    expect(modeOf(into)).toBe(0o700);
  });

  test("a file that does not match its recorded digest is refused by name, without its text", () => {
    const wrong = { ...file("lib/check.ts", "planted"), sha256: sha256("x") };
    const staged = stageFiles(join(scratch, "mismatch"), [file("ok"), wrong]);
    expect(staged).toMatchObject({
      ok: false,
      failure: { code: "digest-mismatch" },
    });
    if (staged.ok) return;
    expect(staged.failure.reason).toContain("lib/check.ts");
    expect(staged.failure.reason).not.toContain("planted");
  });

  test("an unsafe path writes nothing", () => {
    const into = join(scratch, "unsafe");
    const staged = stageFiles(into, [file("ok"), file("../escaped")]);
    expect(staged).toMatchObject({ ok: false, failure: { code: "invalid" } });
    expect(existsSync(into)).toBe(false);
    expect(existsSync(join(scratch, "escaped"))).toBe(false);
  });

  test("no files make an empty directory, so the mount exists", () => {
    const into = join(scratch, "none");
    expect(stageFiles(into, []).ok).toBe(true);
    expect(readdirSync(into)).toEqual([]);
  });

  test("copies of host files are checked against the digests verified before, after they were copied", () => {
    const from = join(scratch, "program");
    writeFileSync(from, "first");
    const into = join(scratch, "copies");
    mkdirSync(into);
    const copy = {
      source: from,
      target: "/runtime/bun",
      sha256: sha256("first"),
    };
    const staged = stageCopies(into, [copy]);
    if (!staged.ok) throw new Error(staged.failure.reason);
    const [mount] = staged.value;
    expect(mount?.target).toBe("/runtime/bun");
    expect(mount?.source).toStartWith(`${into}/`);
    expect(mount?.source).not.toContain("program");
    expect(readFileSync(mount?.source ?? "", "utf8")).toBe("first");
    expect(modeOf(mount?.source ?? "")).toBe(0o555);

    writeFileSync(from, "second");
    const later = join(scratch, "later");
    mkdirSync(later);
    expect(stageCopies(later, [copy])).toMatchObject({
      ok: false,
      failure: { code: "digest-mismatch" },
    });
  });
});

/** A process that opens a stage, prints where, and then does what `after` says. */
const stageThen = (after: string) => `
  import { statSync } from "node:fs";
  import { openStage } from ${JSON.stringify(join(import.meta.dir, "staging.ts"))};
  const stage = openStage();
  if (!stage.ok) throw new Error(stage.failure.reason);
  if (!statSync(stage.value.directory).isDirectory()) throw new Error("stage is missing");
  console.log(stage.value.directory);
  ${after}`;

/** Open a stage here, which judges every other one, and remove it again. */
function openAndRemove(): void {
  const stage = openStage();
  if (!stage.ok) throw new Error(stage.failure.reason);
  stage.value.remove();
}

// Whether a process has ended is read from the process namespace in /proc.
describe.skipIf(process.platform !== "linux")("a stage left behind", () => {
  test("by a process killed outright is removed by the next stage opened", () => {
    const { signalCode, stdout, stderr } = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        stageThen('process.kill(process.pid, "SIGKILL");'),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect({ signalCode, stderr: stderr.toString() }).toEqual({
      signalCode: "SIGKILL",
      stderr: "",
    });
    const left = stdout.toString().trim();
    expect(left).toStartWith(stagePrefix());
    openAndRemove();
    expect(existsSync(left)).toBe(false);
  });

  test("by a process that still runs, or naming no process, is kept", async () => {
    const running = Bun.spawn(
      [process.execPath, "-e", stageThen("await Bun.sleep(60_000);")],
      { stdout: "pipe", stderr: "pipe" },
    );
    const unnamed = mkdtempSync(stagePrefix());
    try {
      const reader = running.stdout.getReader();
      let printed = "";
      while (!printed.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        printed += new TextDecoder().decode(value);
      }
      const held = printed.trim();
      expect(held).toStartWith(stagePrefix());
      openAndRemove();
      expect(existsSync(held)).toBe(true);
      expect(existsSync(unnamed)).toBe(true);
    } finally {
      running.kill("SIGTERM");
      await running.exited;
      rmSync(unnamed, { recursive: true, force: true });
    }
  });
});
