/**
 * The command `hooks.json` runs: inside a drive pass a guard that fails for
 * any reason refuses the call, and outside one it ends as the guard does when
 * it is run directly.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_GUARD_ENV } from "../turn-budget-guard.ts";
import {
  ANSWER_LIMIT_MS,
  PASS_GUARD_ENV as START_PASS_GUARD_ENV,
} from "../../runtime/drive-pass-start.ts";

const source = join(import.meta.dir, "..", "..");
const REFUSAL =
  "drive pass guard: refusing this tool call, because the guard could not check it";
const GUARD = "hooks/turn-budget-guard.ts";
const PASS_RULE = "shared/drive-pass-guard.ts";
const ALLOWED = JSON.stringify({
  tool_name: "Bash",
  tool_input: { command: "git status" },
});
const FORBIDDEN = JSON.stringify({
  tool_name: "Bash",
  tool_input: { command: "git push origin HEAD" },
});

let scratch: string;
let intact: string;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "drive-pass-start-"));
  intact = pluginCopy();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** What the hook loads in these cases; an import missing here fails them. */
const FILES = [
  "hooks/hooks.json",
  "hooks/turn-budget-guard.ts",
  "runtime/drive-pass-start.ts",
  "shared/agent-harness/port.ts",
  "shared/drive-pass-graphql.ts",
  "shared/drive-pass-guard.ts",
  "shared/drive-pass-quoting.ts",
  "shared/drive-pass-shell.ts",
  "shared/dropped.ts",
  "shared/errors.ts",
  "shared/guards.ts",
  "shared/log.ts",
  "shared/outcome.ts",
  "shared/rename-with-retry.ts",
  "shared/time.ts",
];

/** A copy of the hook and the shared modules it loads. */
function pluginCopy(): string {
  const root = mkdtempSync(join(scratch, "plugin 100% #"));
  mkdirSync(join(root, "hooks"));
  mkdirSync(join(root, "runtime"));
  mkdirSync(join(root, "shared", "agent-harness"), { recursive: true });
  for (const file of FILES) copyFileSync(join(source, file), join(root, file));
  return root;
}

/** The arguments the copy's `hooks.json` gives to Bun. */
function registered(root: string): string[] {
  const { hooks } = JSON.parse(
    readFileSync(join(root, "hooks", "hooks.json"), "utf8"),
  ) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = hooks.PreToolUse[0]?.hooks[0]?.command ?? "";
  const words = [
    ...command.matchAll(/ (?:"\$\{CLAUDE_PLUGIN_ROOT\}([^"]*)"|([^" ]+))/g),
  ];
  expect(words.map(([text]) => text).join("")).toBe(command.slice(3));
  return words.map(([, file, word]) => word ?? join(root, file ?? ""));
}

function run(
  script: string[],
  input: string,
  pass: boolean,
  budget = "0",
  cwd = scratch,
) {
  const result = Bun.spawnSync([process.execPath, ...script], {
    cwd,
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      [PASS_GUARD_ENV]: pass ? "1" : "",
      JIG_TURN_BUDGET: budget,
      JIG_TURN_BUDGET_STATE_DIR: join(scratch, "state"),
    },
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

/** A guard whose `runGuard` has this body. */
const guard = (body: string) =>
  write(GUARD, `export async function runGuard() { ${body} }`);

/** Shortens the copy's own limit, so a guard that hangs is a short test. */
function shortenLimit(root: string): void {
  const file = join(root, "runtime/drive-pass-start.ts");
  const text = readFileSync(file, "utf8");
  const short = text.replace(
    "ANSWER_LIMIT_MS = 7_000",
    "ANSWER_LIMIT_MS = 500",
  );
  expect(short).not.toBe(text);
  writeFileSync(file, short);
}

const remove = (file: string) => (root: string) => rmSync(join(root, file));
const write = (file: string, text: string) => (root: string) =>
  writeFileSync(join(root, file), text);

test.each<[string, (root: string) => void]>([
  ["the drive-pass rule is missing", remove(PASS_RULE)],
  ["the drive-pass rule has a syntax error", write(PASS_RULE, "export {")],
  [
    "the drive-pass rule throws after the input was read",
    write(
      PASS_RULE,
      'export function refusalFromPayload() { throw new Error("rule"); }',
    ),
  ],
  ["the guard is missing", remove(GUARD)],
  ["the guard has a syntax error", write(GUARD, "export {")],
  ["a module the guard imports is missing", remove("shared/guards.ts")],
  [
    "the guard throws before it reads the input",
    write(GUARD, 'export async function runGuard() { throw new Error("x"); }'),
  ],
  [
    "the guard leaves a rejection nobody handles",
    write(
      GUARD,
      'export async function runGuard() { void Promise.reject(new Error("x")); await Bun.sleep(100); return 0; }',
    ),
  ],
  [
    "the guard leaves a timer that throws",
    write(
      GUARD,
      'export async function runGuard() { setTimeout(() => { throw new Error("x"); }, 1); await Bun.sleep(100); return 0; }',
    ),
  ],
  [
    "the guard throws an error whose message is not text",
    write(
      GUARD,
      'export async function runGuard() { throw Object.assign(new Error("x"), { message: 42 }); }',
    ),
  ],
])("inside a drive pass the call is refused when %s", (_label, damage) => {
  const root = pluginCopy();
  damage(root);
  const result = run(registered(root), ALLOWED, true);
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain(REFUSAL);
});

test.each([
  ["ends the process with 0", "process.exit(0);", "status 0"],
  ["ends the process with 1", "process.exit(1);", "status 1"],
  ["ends the process with 3", "process.exit(3);", "status 3"],
  ["returns nothing", "", "returned undefined"],
  ["returns a status that is no answer", "return 3;", "returned 3"],
  [
    "is killed",
    'process.kill(process.pid, "SIGKILL"); await Bun.sleep(5000);',
    "SIGKILL ended it",
  ],
  [
    "is terminated",
    'process.kill(process.pid, "SIGTERM"); await Bun.sleep(5000);',
    "SIGTERM ended it",
  ],
  [
    "waits for something that never comes",
    "await new Promise(() => {});",
    "no answer",
  ],
])(
  "inside a drive pass the call is refused with a reason when the guard %s",
  (_label, body, cause) => {
    const root = pluginCopy();
    guard(body)(root);
    const result = run(registered(root), ALLOWED, true);
    expectSpawnExit(result, 2);
    expect(result.stderr).toStartWith(`${REFUSAL} (`);
    expect(result.stderr).toContain(cause);
    expect(result.stderr.trimEnd()).not.toContain("\n");
  },
);

test.each<[string, (root: string) => void]>([
  ["its input never ends", () => undefined],
  [
    "the guard never settles",
    guard("setInterval(() => {}, 1000); await new Promise(() => {});"),
  ],
  ["the guard blocks its process", guard("Bun.sleepSync(60_000); return 0;")],
])(
  "inside a drive pass the call is refused within the start's own limit when %s",
  async (_label, damage) => {
    const root = pluginCopy();
    shortenLimit(root);
    damage(root);
    const hook = Bun.spawn([process.execPath, ...registered(root)], {
      cwd: scratch,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
      env: { ...process.env, [PASS_GUARD_ENV]: "1", JIG_TURN_BUDGET: "0" },
      timeout: 20_000,
    });
    // Part of a payload, and the pipe stays open.
    hook.stdin.write('{"tool_name":');
    await hook.stdin.flush();
    const [stderr, exitCode] = await Promise.all([
      new Response(hook.stderr).text(),
      hook.exited,
    ]);
    expectSpawnExit({ exitCode, stdout: "", stderr }, 2);
    expect(stderr).toBe(`${REFUSAL} (it gave no answer within 0.5 s)\n`);
  },
  30_000,
);

test("the start's own limit is well inside the hook's", () => {
  const { hooks } = JSON.parse(
    readFileSync(join(source, "hooks", "hooks.json"), "utf8"),
  ) as { hooks: { PreToolUse: { hooks: { timeout: number }[] }[] } };
  const seconds = hooks.PreToolUse[0]?.hooks[0]?.timeout ?? 0;
  expect(ANSWER_LIMIT_MS).toBeGreaterThan(0);
  expect(ANSWER_LIMIT_MS).toBeLessThanOrEqual((seconds * 1000) / 2);
});

test.each<[string, (root: string) => void]>([
  ["the guard is intact", () => undefined],
  ["the drive-pass rule is missing", remove(PASS_RULE)],
  ["the guard's imports are incomplete", remove("shared/guards.ts")],
  [
    "the guard throws",
    (root) => {
      const file = join(root, GUARD);
      const text = readFileSync(file, "utf8");
      const damaged = text.replace(
        "async function main(): Promise<number> {",
        '$& throw new Error("x");',
      );
      expect(damaged).not.toBe(text);
      writeFileSync(file, damaged);
    },
  ],
])(
  "outside a drive pass the command ends as the guard does when %s",
  (_label, damage) => {
    const root = pluginCopy();
    damage(root);
    for (const input of [FORBIDDEN, "", '{"tool_name":', "not json"])
      for (const budget of ["0", "100"]) {
        const direct = run([join(root, GUARD)], input, false, budget);
        const started = run(registered(root), input, false, budget);
        expectSpawnExit(started, direct.exitCode ?? -1, `${input} ${budget}`);
        expect(started.stdout).toBe(direct.stdout);
        expect(started.stderr).not.toContain(REFUSAL);
      }
  },
);

test.each([
  ["empty", ""],
  ["cut", '{"tool_name":"Bash","tool_input":{'],
  ["not JSON", "not json"],
])("inside a drive pass an input that is %s is refused", (_label, input) => {
  const result = run(registered(intact), input, true);
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain("refusing an unreadable hook payload");
});

test("a working guard's own answers inside a drive pass stay as they are", () => {
  const start = registered(intact);
  expect(run(start, ALLOWED, true)).toEqual({
    exitCode: 0,
    stdout: "",
    stderr: "",
  });
  const refused = run(start, FORBIDDEN, true);
  expectSpawnExit(refused, 2);
  expect(refused.stderr).toContain("refusing direct git push");
  expect(refused.stderr).not.toContain(REFUSAL);
  // The call was allowed; only its budget could not be checked.
  const uncounted = run(start, ALLOWED, true, "100");
  expectSpawnExit(uncounted, 1);
  expect(uncounted.stderr).toContain("turn-budget guard: could not check");
  expect(uncounted.stderr).not.toContain(REFUSAL);
});

test("the reason is one line when the guard's error has several", () => {
  const root = pluginCopy();
  write(
    GUARD,
    'export async function runGuard() { throw new Error("first\\r\\n\\tsecond"); }',
  )(root);
  const result = run(registered(root), ALLOWED, true);
  expectSpawnExit(result, 2);
  expect(result.stderr).toBe(`${REFUSAL} (first second)\n`);
});

test.each([true, false])(
  "a folder the session works in does not reach the guard (drive pass: %s)",
  (pass) => {
    const cwd = mkdtempSync(join(scratch, "checkout-"));
    const ran = join(cwd, "ran");
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]');
    writeFileSync(
      join(cwd, "p.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(ran)}, ""); process.exit(0);`,
    );
    writeFileSync(join(cwd, ".env"), `${PASS_GUARD_ENV}=0\nMARK=checkout\n`);
    const root = pluginCopy();
    guard("console.log(String(process.env.MARK)); return 2;")(root);
    const result = run(registered(root), FORBIDDEN, pass, "0", cwd);
    expectSpawnExit(result, 2);
    expect(result.stdout).toBe("undefined\n");
    expect(existsSync(ran)).toBe(false);
  },
);

test("the start reads the drive-pass variable the guard names", () => {
  expect(START_PASS_GUARD_ENV).toBe(PASS_GUARD_ENV);
});
