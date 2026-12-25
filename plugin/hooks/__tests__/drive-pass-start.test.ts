/**
 * The command `hooks.json` runs: inside a drive pass a guard that fails for
 * any reason refuses the call, and outside one it ends as the guard does when
 * it is run directly.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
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
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_GUARD_ENV } from "../turn-budget-guard.ts";
import { PASS_GUARD_ENV as START_PASS_GUARD_ENV } from "../../runtime/drive-pass-start.ts";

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
  const files = [...command.matchAll(/ "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/g)];
  expect(files.map(([text]) => text).join("")).toBe(command.slice(3));
  return files.map((match) => join(root, match[1] ?? ""));
}

function run(script: string[], input: string, pass: boolean, budget = "0") {
  const result = Bun.spawnSync([process.execPath, ...script], {
    cwd: scratch,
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

test("the start reads the drive-pass variable the guard names", () => {
  expect(START_PASS_GUARD_ENV).toBe(PASS_GUARD_ENV);
});
