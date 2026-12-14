/**
 * Startup-budget contracts for `plugin/jig.ts`:
 * - Pure Optique command definitions stay free of runtime handlers so `--help`,
 *   `<command> --help`, and shell completion never import business logic.
 * - Single-command runs, `dispatch run`, and withheld `upgrade --scheduled`
 *   ticks load only the modules their code path actually executes.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const ROOT = resolve(import.meta.dir, "../..");
const PLUGIN = join(ROOT, "plugin");
const ENTRY = join(PLUGIN, "jig.ts");

const COMMAND_MODULES = [
  "plugin/runtime/verb-commands.ts",
  "plugin/gc/command.ts",
  "plugin/dispatch/command.ts",
  "plugin/hub/command.ts",
  "plugin/ask/command.ts",
  "plugin/send/command.ts",
  "plugin/budget/command.ts",
  "plugin/worker/command.ts",
] as const;

const FORBIDDEN_IN_PARSERS = [
  /^plugin\/(gc|dispatch|hub|ask|send|budget|worker)\/(component|cli)\.ts$/,
  /\/tick\.ts$/,
  /\/dashboard\.ts$/,
  /\/harness\.ts$/,
  /\/upgrade\.ts$/,
  /\/state\.ts$/,
  /\/consumer\.ts$/,
  /\/yaml\.ts$/,
];

function loadedModulesFor(
  argv: readonly string[],
  envExtra: NodeJS.ProcessEnv = {},
): string[] {
  const probe = `
const { main } = await import(${JSON.stringify(ENTRY)});
try { await main(${JSON.stringify([...argv])}); } catch {}
const loaded = Object.keys(require.cache)
  .map((p) => p.replaceAll("\\\\", "/"))
  .filter((p) => p.includes("/plugin/"))
  .map((p) => p.slice(p.indexOf("/plugin/") + 1))
  .sort();
process.stdout.write("\\n__LOADED__\\n" + JSON.stringify(loaded));
`;
  const home = mkdtempSync(join(tmpdir(), "jig-lazy-"));
  try {
    mkdirSync(join(home, ".jig"), { recursive: true });
    writeFileSync(
      join(home, ".jig", "jig.yaml"),
      "upgrade:\n  enabled: false\n",
    );
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", probe],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: join(home, ".jig"),
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CODEX_HOME: join(home, ".codex"),
          ...envExtra,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(result, 0);
    const marker = "\n__LOADED__\n";
    const stdout = result.stdout.toString();
    const index = stdout.lastIndexOf(marker);
    expect(index).toBeGreaterThanOrEqual(0);
    return JSON.parse(stdout.slice(index + marker.length)) as string[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("pure Optique command modules import no runtime component, CLI, YAML, or SQLite modules", async () => {
  for (const rel of COMMAND_MODULES) {
    const built = await Bun.build({
      entrypoints: [join(ROOT, rel)],
      target: "bun",
      metafile: true,
    });
    expect(built.success).toBe(true);
    expect(built.metafile).toBeDefined();
    if (!built.metafile) continue;
    const inputs = Object.keys(built.metafile.inputs).map((file) =>
      relative(ROOT, resolve(ROOT, file)).replaceAll("\\", "/"),
    );
    expect(inputs.length).toBeLessThanOrEqual(12);
    for (const pattern of FORBIDDEN_IN_PARSERS) {
      expect(inputs.filter((file) => pattern.test(file))).toEqual([]);
    }
  }
});

test("jig --help loads only pure command definitions and zero component implementations", () => {
  const loaded = loadedModulesFor(["--help"]);
  expect(loaded).toContain("plugin/jig.ts");
  expect(loaded).toContain("plugin/runtime/verb-commands.ts");
  expect(
    loaded.filter((file) =>
      /^plugin\/(gc|dispatch|hub|ask|send|budget|worker)\/(component|cli)\.ts$/.test(
        file,
      ),
    ),
  ).toEqual([]);
  expect(loaded.length).toBeLessThanOrEqual(22);
});

test("jig budget --help loads only budget's parser, never sibling commands or implementations", () => {
  const loaded = loadedModulesFor(["budget", "--help"]);
  expect(loaded).toContain("plugin/budget/command.ts");
  expect(
    loaded.filter((file) => /^plugin\/(gc|dispatch|hub|ask|send)\//.test(file)),
  ).toEqual([]);
  expect(loaded).not.toContain("plugin/budget/component.ts");
});

test("jig dispatch run bypasses Optique and unrelated components", () => {
  const loaded = loadedModulesFor(["dispatch", "run", "--help"]);
  expect(loaded).toContain("plugin/dispatch/run.ts");
  expect(loaded).not.toContain("plugin/shared/vendor/optique.mjs");
  expect(
    loaded.filter(
      (file) =>
        /^plugin\/(gc|ask|send|budget)\//.test(file) ||
        /^plugin\/hub\/(component|command|process)\b/.test(file) ||
        /^plugin\/dispatch\/(component|cli|command)\.ts$/.test(file),
    ),
  ).toEqual([]);
});

test("withheld jig upgrade --scheduled loads no components, harness, or upgrade runner", () => {
  const loaded = loadedModulesFor(["upgrade", "--scheduled"]);
  expect(loaded).toContain("plugin/runtime/scheduled-upgrade.ts");
  expect(loaded).not.toContain("plugin/runtime/harness.ts");
  expect(loaded).not.toContain("plugin/runtime/upgrade.ts");
  expect(
    loaded.filter((file) =>
      /^plugin\/(gc|dispatch|hub|ask|send|budget|worker)\//.test(file),
    ),
  ).toEqual([]);
});
