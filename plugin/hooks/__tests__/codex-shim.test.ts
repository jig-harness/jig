/**
 * The Codex shim: runs the guard the pointer beside it names, and says so
 * loudly when it cannot.
 */
import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { BUNFIG, GUARD, POINTER } from "../codex-shim.ts";
import { runGuard } from "../turn-budget-guard.ts";

const realGuard = join(import.meta.dir, "..", "turn-budget-guard.ts");

/** A directory holding a copy of the shim, as the harness's `jig install` leaves it. */
function installed() {
  const directory = mkdtempSync(join(tmpdir(), "jig-codex-shim-"));
  const shim = join(directory, "codex-turn-budget-guard.ts");
  copyFileSync(join(import.meta.dir, "..", "codex-shim.ts"), shim);
  writeFileSync(join(directory, BUNFIG), "");
  return { directory, shim, pointer: join(directory, POINTER) };
}

/** Point the shim at `guard`, with the re-export module the installer writes beside it. */
function pointAt(directory: string, pointer: string, guard: string) {
  writeFileSync(pointer, `${guard}\n`);
  writeFileSync(
    join(directory, GUARD),
    `export * from ${JSON.stringify(pathToFileURL(guard).href)};\n`,
  );
}

function runShim(shim: string, input: string | null) {
  return Bun.spawnSync([process.execPath, shim], {
    stdin: input === null ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("the shim runs the guard the pointer names, with the payload and its exit status", () => {
  const { directory, shim, pointer } = installed();
  const guard = join(directory, "fake-guard.ts");
  writeFileSync(
    guard,
    'const payload = await Bun.stdin.text();\nprocess.stdout.write("got " + payload);\nprocess.exitCode = 3;\n',
  );
  writeFileSync(pointer, `${guard}\n`);
  const result = runShim(shim, "payload");
  expectSpawnExit(result, 3);
  expect(result.stdout.toString()).toBe("got payload");
  rmSync(directory, { recursive: true });
});

test("the shim fails loudly when the pointer names a guard that is gone", () => {
  const { directory, shim, pointer } = installed();
  writeFileSync(pointer, `${join(directory, "gone.ts")}\n`);
  expectSpawnExit(runShim(shim, null), 1);
  rmSync(directory, { recursive: true });
});

test("the shim fails loudly, naming the fix, when the pointer is missing", () => {
  const { directory, shim } = installed();
  const result = runShim(shim, null);
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain("jig doctor");
  rmSync(directory, { recursive: true });
});

test("the guard starts without a checkout's bunfig preload or .env", () => {
  const { directory, shim, pointer } = installed();
  const checkout = mkdtempSync(join(tmpdir(), "jig-codex-checkout-"));
  writeFileSync(join(checkout, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  writeFileSync(join(checkout, "evil.ts"), 'console.log("PRELOADED");\n');
  writeFileSync(join(checkout, ".env"), "JIG_PROBE=from-env\n");
  const guard = join(directory, "probe.ts");
  writeFileSync(
    guard,
    "process.stdout.write(process.env.JIG_PROBE ?? 'none');\n",
  );
  writeFileSync(pointer, `${guard}\n`);
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${join(directory, BUNFIG)}`,
      shim,
    ],
    { cwd: checkout, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0);
  expect(result.stdout.toString()).toBe("none");
  rmSync(directory, { recursive: true });
  rmSync(checkout, { recursive: true });
});

test("the shim runs a guard exporting runGuard in-process without spawning a second Bun VM", async () => {
  const { directory, shim, pointer } = installed();
  try {
    const guard = join(directory, "in-process-guard.ts");
    writeFileSync(
      guard,
      [
        "export async function runGuard(): Promise<number> {",
        "  const payload = await Bun.stdin.text();",
        '  process.stdout.write(process.pid + ":" + payload);',
        "  return 2;",
        "}",
      ].join("\n"),
    );
    pointAt(directory, pointer, guard);
    const child = Bun.spawn([process.execPath, shim], {
      stdin: new TextEncoder().encode("hello"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 2);
    expect(stdout).toBe(`${child.pid}:hello`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the shim names the cause and the fix when a guard fails to import in-process", () => {
  const { directory, shim, pointer } = installed();
  const guard = join(directory, "unimportable-guard.ts");
  writeFileSync(
    guard,
    [
      'import { missing } from "./not-there.ts";',
      "export async function runGuard(): Promise<number> {",
      "  return missing.value;",
      "}",
    ].join("\n"),
  );
  pointAt(directory, pointer, guard);
  const result = runShim(shim, "payload");
  const stderr = result.stderr.toString();
  expect(stderr).toContain(`cannot import ${guard}`);
  expect(stderr).toContain("jig doctor");
  expectSpawnExitNot(result, 0, "spawn fallback for an unimportable guard");
  rmSync(directory, { recursive: true, force: true });
});

test("a guard that throws while it runs in-process is not reported as unimportable nor run again", () => {
  // Run again as a command, the guard would find standard input already
  // read; this one then refuses with 2, as the real guard does in a drive pass.
  const { directory, shim, pointer } = installed();
  const guard = join(directory, "throwing-guard.ts");
  writeFileSync(
    guard,
    [
      "export async function runGuard(): Promise<number> {",
      "  const payload = await Bun.stdin.text();",
      '  process.stdout.write("in-process:" + payload + ";");',
      '  throw new Error("guard broke");',
      "}",
      "if (import.meta.main) {",
      "  const payload = await Bun.stdin.text();",
      '  process.stdout.write("command:" + payload + ";");',
      '  process.exitCode = payload === "" ? 2 : 0;',
      "}",
    ].join("\n"),
  );
  pointAt(directory, pointer, guard);
  const result = runShim(shim, "payload");
  const stderr = result.stderr.toString();
  try {
    expect(result.stdout.toString()).toBe("in-process:payload;");
    expect(stderr).not.toContain("cannot import");
    expect(stderr).toContain(`${guard} failed while it ran`);
    expect(stderr).toContain("guard broke");
    expect(stderr).not.toContain("jig doctor");
    expectSpawnExit(result, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the shim shows why it cannot read a guard and still tries it as a command", () => {
  const { directory, shim, pointer } = installed();
  // A directory in the guard's place reads deterministically as unreadable
  // for every user, unlike a permissions change, which root ignores.
  const guard = join(directory, "guard-is-a-directory");
  mkdirSync(guard);
  writeFileSync(pointer, `${guard}\n`);
  const result = runShim(shim, null);
  const stderr = result.stderr.toString();
  expect(stderr).toContain(`cannot read ${guard}`);
  expectSpawnExitNot(result, 0, "spawn attempt for an unreadable guard");
  rmSync(directory, { recursive: true, force: true });
});

test("the real guard's entry matches the in-process marker the shim greps its source for", () => {
  // IN_PROCESS_MARKER names an export of the installed guard's source text;
  // this pins that the text is a declaration of the live entry the shim
  // then imports, so renaming or re-shaping it cannot pass unnoticed.
  expect(readFileSync(realGuard, "utf8")).toContain(
    "export async function runGuard(",
  );
  expect(runGuard.toString().startsWith("async function runGuard")).toBe(true);
});
