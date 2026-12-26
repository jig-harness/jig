/**
 * The Codex shim: runs the guard the pointer beside it names, and says so
 * loudly when it cannot.
 */
import { expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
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
import { BUNFIG, GUARD, PASS_GUARD_ENV, POINTER } from "../codex-shim.ts";
import {
  PASS_GUARD_ENV as GUARD_PASS_ENV,
  runGuard,
} from "../turn-budget-guard.ts";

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

function runShim(
  shim: string,
  input: string | null,
  env: Record<string, string> = {},
) {
  return Bun.spawnSync([process.execPath, shim], {
    env: { ...process.env, ...env },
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

const PASS = { [PASS_GUARD_ENV]: "1", JIG_TURN_BUDGET: "0" };
const NO_PASS = { [PASS_GUARD_ENV]: "0", JIG_TURN_BUDGET: "0" };
const REFUSED = "refusing this tool call";
const bash = (command: string) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  });

/** The shim beside a copy of the real guard and the shared modules it loads. */
function installedReal() {
  const at = installed();
  const plugin = join(at.directory, "plugin");
  for (const part of ["hooks/turn-budget-guard.ts", "shared"])
    cpSync(join(import.meta.dir, "..", "..", part), join(plugin, part), {
      recursive: true,
      filter: (source) => !source.includes("__tests__"),
    });
  const guard = join(plugin, "hooks", "turn-budget-guard.ts");
  pointAt(at.directory, at.pointer, guard);
  return {
    ...at,
    guard,
    passGuard: join(plugin, "shared", "drive-pass-guard.ts"),
  };
}

test("the shim reads the drive pass variable the guard reads", () => {
  expect(PASS_GUARD_ENV).toBe(GUARD_PASS_ENV);
});

test("an intact guard in a drive pass allows and refuses through the shim", () => {
  const { directory, shim } = installedReal();
  try {
    const allowed = runShim(shim, bash("git status"), PASS);
    expectSpawnExit(allowed, 0);
    expect(allowed.stderr.toString()).toBe("");
    const refused = runShim(shim, bash("git push origin HEAD"), PASS);
    expectSpawnExit(refused, 2);
    // Its own reason, not the shim's for a guard without a verdict.
    expect(refused.stderr.toString()).not.toBe("");
    expect(refused.stderr.toString()).not.toContain(REFUSED);
    expectSpawnExit(runShim(shim, "not json", PASS), 2);
    // A budget that cannot be checked is a report, not a refusal.
    const budget = runShim(shim, bash("git status"), {
      ...PASS,
      JIG_TURN_BUDGET: "many",
    });
    expectSpawnExit(budget, 1);
    expect(budget.stderr.toString()).not.toContain(REFUSED);
    expectSpawnExit(runShim(shim, bash("git push origin HEAD"), NO_PASS), 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["missing", "a syntax error"])(
  "a drive pass refuses when drive-pass-guard.ts is broken: %s",
  (fault) => {
    const { directory, shim, passGuard } = installedReal();
    try {
      if (fault === "missing") rmSync(passGuard);
      else writeFileSync(passGuard, "export const = ;\n");
      const push = bash("git push origin HEAD");
      const result = runShim(shim, push, PASS);
      expectSpawnExit(result, 2);
      expect(result.stderr.toString()).toContain(REFUSED);
      expectSpawnExit(runShim(shim, push, NO_PASS), 0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each([
  [
    "throws on a bad payload",
    "export async function runGuard(): Promise<number> {\n  JSON.parse(await Bun.stdin.text());\n  return 0;\n}\n",
  ],
  [
    "throws before it reads the payload",
    'export async function runGuard(): Promise<number> {\n  throw new Error("guard broke");\n}\n',
  ],
  ["does not load", "export async function runGuard( {\n"],
  ["crashes as a command", 'throw new Error("guard broke");\n'],
  ["is gone", null],
])(
  "a guard that %s refuses in a drive pass and exits 1 elsewhere",
  (_, source) => {
    const { directory, shim, pointer } = installed();
    try {
      const guard = join(directory, "broken-guard.ts");
      if (source !== null) writeFileSync(guard, source);
      pointAt(directory, pointer, guard);
      const result = runShim(shim, "not json", PASS);
      expectSpawnExit(result, 2);
      expect(result.stderr.toString()).toContain(REFUSED);
      const outside = runShim(shim, "not json", NO_PASS);
      expectSpawnExit(outside, 1);
      expect(outside.stderr.toString()).not.toContain(REFUSED);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a missing pointer refuses in a drive pass", () => {
  const { directory, shim } = installed();
  const result = runShim(shim, bash("git push origin HEAD"), PASS);
  expectSpawnExit(result, 2);
  expect(result.stderr.toString()).toContain(REFUSED);
  rmSync(directory, { recursive: true });
});
