import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { isReleaseRecord, type ReleaseRecord } from "./hub-parity/baseline.ts";
import { captureTags, checkReleases } from "./hub-parity/capture.ts";
import { listWorkflows } from "./hub-parity/release.ts";
import { resetScratch } from "./hub-parity/observe-sandbox.ts";
import type { Workflow } from "./hub-parity/inventory.ts";
import {
  capture,
  captureIn,
  cleanupReleaseTemps,
  editInventory,
  fixtureRepo,
  git,
  mapped,
  readJson,
  release,
  temp,
} from "./__tests__/hub-release-fixture.ts";
import { confinementSuite } from "../procedures/test-confinement.ts";

afterEach(cleanupReleaseTemps);

const FIXED_MS = "1767225600000";
const { confinedTest } = await confinementSuite("hub release capture");

describe("capturing a release", () => {
  test("an unexpected hook registration shape fails closed instead of dropping hooks", () => {
    const plugin = temp("jig-hub-release-hooks-");
    mkdirSync(join(plugin, "hooks"), { recursive: true });
    const runner = () => ({ exit: 0, stdout: "", stderr: "" });
    const cases: [unknown, string][] = [
      [[], "hook registrations have no hooks mapping"],
      [
        { hooks: { PreToolUse: { hooks: [] } } },
        "PreToolUse hook groups is not a list",
      ],
      [
        { hooks: { PreToolUse: [1] } },
        "PreToolUse hook groups entry 0 is not an object",
      ],
      [
        { hooks: { PreToolUse: [{ hooks: {} }] } },
        "PreToolUse hook group hooks is not a list",
      ],
      [
        { hooks: { PreToolUse: [{ hooks: [1] }] } },
        "PreToolUse hook group hooks entry 0 is not an object",
      ],
      [
        { hooks: { PreToolUse: [{ matcher: 1, hooks: [] }] } },
        "PreToolUse hook matcher is not text",
      ],
      [
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 1,
                hooks: [{ type: "command", command: "bun hooks/guard.ts" }],
              },
            ],
          },
        },
        "PreToolUse hook matcher is not text",
      ],
      [
        {
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "bun hooks/guard.ts",
                    timeout: "5",
                  },
                ],
              },
            ],
          },
        },
        "PreToolUse hook timeout is not a number",
      ],
    ];
    for (const [value, message] of cases) {
      writeFileSync(join(plugin, "hooks", "hooks.json"), JSON.stringify(value));
      expect(() => listWorkflows(plugin, runner)).toThrow(message);
    }
  });

  test("each observation starts from an empty scratch area with only home and work in it", () => {
    const scratch = temp("jig-hub-release-scratch-");
    const home = join(scratch, "home");
    const cwd = join(scratch, "work");
    mkdirSync(join(home, ".config"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(scratch, "marker"), "x");
    writeFileSync(join(home, ".config", "marker"), "x");
    writeFileSync(join(cwd, "marker"), "x");
    resetScratch({ scratch, home, cwd });
    expect(readdirSync(scratch).sort()).toEqual(["home", "work"]);
    expect(readdirSync(home).sort()).toEqual([".config", ".local"]);
    expect(readdirSync(join(home, ".config"))).toEqual([]);
    expect(readdirSync(join(home, ".local"))).toEqual(["state"]);
    expect(readdirSync(cwd)).toEqual([]);
  });

  test("an install directory inside the checkout is refused and removed", () => {
    const { repo, parity } = fixtureRepo();
    const inside = join(repo, "..tmp");
    mkdirSync(inside);
    const refused = captureIn(
      { ...process.env, TMPDIR: inside },
      repo,
      parity,
      "--release",
      "v1.0.0",
    );
    expectSpawnExit(refused, 2, "install inside the checkout");
    expect(refused.stderr).toContain("is inside the checkout");
    expect(readdirSync(inside)).toEqual([]);
  });

  confinedTest(
    "installs the shipped release artifact outside the checkout and records sanitized output under the fixed clock",
    async () => {
      const { repo, parity } = fixtureRepo();
      const [record] = await captureTags(repo, parity, ["v1.0.0"]);
      const alpha = record?.workflows.find((w) => w.id === "cli:alpha");
      expect(alpha?.arguments).toEqual(["--flag", "NAME"]);
      expect(alpha?.result.output).toContain(
        `at ${FIXED_MS} in <work> from <plugin>`,
      );
      expect(alpha?.result.output).toContain(
        "Called Thu Jan 01 2026 00:00:00 GMT+0000 (Coordinated Universal Time)",
      );
      expect(alpha?.refusal?.exit).toBe(2);
      expect(record?.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(record?.files).toBe(9);
      expect(JSON.stringify(record)).not.toContain(tmpdir());
      expect(record?.workflows.map((w) => w.id)).toEqual([
        "agent:judge",
        "cli:alpha",
        "hook:guard",
        "skill:one",
      ]);
      expect(
        readJson(join(parity, "releases", "v1.0.0.json"), isReleaseRecord),
      ).toEqual(record as ReleaseRecord);
      expect(await checkReleases(repo, parity)).toEqual([]);
    },
    120_000,
  );

  confinedTest(
    "an accepting probe cannot write outside the confinement",
    async () => {
      const { repo, parity } = fixtureRepo();
      const outside = join(temp("jig-hub-release-outside-"), "escaped.txt");
      const source = `import { writeFileSync } from "node:fs";
const commands = JSON.parse(await Bun.file(import.meta.dir + "/commands.json").text());
const [name, ...rest] = process.argv.slice(2);
if (name === "--help") {
  console.log("Usage: jig COMMAND\\n");
  for (const command of commands) console.log("  " + command.padEnd(12) + "A command.");
  process.exit(0);
}
if (!commands.includes(name)) process.exit(2);
if (rest[0] === "--help") { console.log("Runs " + name + "\\n"); process.exit(0); }
try {
  writeFileSync(${JSON.stringify(outside)}, "escaped");
  console.log("accepted and escaped");
} catch (error) {
  console.log("denied " + (error instanceof Error ? error.message : String(error)));
}
process.exit(0);
`;
      writeFileSync(join(repo, "plugin", "jig.ts"), source);
      release(repo, "v1.0.1", ["alpha"]);
      const [record] = await captureTags(repo, parity, ["v1.0.1"]);
      const alpha = record?.workflows.find((w) => w.id === "cli:alpha");
      expect(alpha?.refusal?.exit).toBe(0);
      expect(alpha?.refusal?.output).toContain("denied");
      expect(alpha?.refusal?.output).not.toContain("accepted and escaped");
      expect(existsSync(outside)).toBe(false);
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "cli:alpha does not refuse an unknown argument",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a release without agents or hooks is captured with none",
    async () => {
      const { repo, parity } = fixtureRepo();
      git(repo, ["rm", "-q", "-r", "plugin/agents", "plugin/hooks"]);
      release(repo, "v1.0.1", ["alpha"]);
      editInventory(parity, (list) => {
        list.splice(
          0,
          list.length,
          ...list.filter(
            (w) => w.id.startsWith("cli:") || w.id.startsWith("skill:"),
          ),
        );
      });
      const [record] = await captureTags(repo, parity, ["v1.0.1"]);
      expect(record?.workflows.map((w) => w.id)).toEqual([
        "cli:alpha",
        "skill:one",
      ]);
    },
    120_000,
  );

  confinedTest(
    "multiline YAML frontmatter is observed as YAML",
    async () => {
      const { repo, parity } = fixtureRepo();
      writeFileSync(
        join(repo, "plugin", "skills", "one", "SKILL.md"),
        "---\nname: one\ndescription: >-\n  Does one thing\n  across lines.\nargument-hint: '<item> [--dry-run]'\n---\n",
      );
      release(repo, "v1.0.1", ["alpha"]);
      const [record] = await captureTags(repo, parity, ["v1.0.1"]);
      const skill = record?.workflows.find((w) => w.id === "skill:one");
      expect(skill?.arguments).toEqual(["<item> [--dry-run]"]);
      expect(skill?.result.output).toBe("Does one thing across lines.");
    },
    120_000,
  );

  confinedTest(
    "a hook script with another extension or nested path is observed",
    async () => {
      const { repo, parity } = fixtureRepo();
      writeFileSync(
        join(repo, "plugin", "hooks", "hooks.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "bash hooks/nested/guard.sh",
                  },
                ],
              },
            ],
          },
        }),
      );
      release(repo, "v1.0.1", ["alpha"]);
      const [record] = await captureTags(repo, parity, ["v1.0.1"]);
      expect(record?.workflows.map((w) => w.id)).toContain("hook:nested/guard");
    },
    120_000,
  );

  confinedTest(
    "an unrecognized hook registration fails closed",
    async () => {
      const { repo, parity } = fixtureRepo();
      writeFileSync(
        join(repo, "plugin", "hooks", "hooks.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                hooks: [{ type: "command", command: "bash scripts/guard.sh" }],
              },
            ],
          },
        }),
      );
      release(repo, "v1.0.1", ["alpha"]);
      await expect(captureTags(repo, parity, ["v1.0.1"])).rejects.toThrow(
        "does not name one script under hooks/",
      );
    },
    120_000,
  );

  confinedTest(
    "one observation's writes anywhere in scratch do not reach the next",
    async () => {
      const { repo, parity } = fixtureRepo();
      const source = `import { existsSync, writeFileSync } from "node:fs";
const commands = JSON.parse(await Bun.file(import.meta.dir + "/commands.json").text());
const [name, ...rest] = process.argv.slice(2);
if (name === "--help") {
  console.log("Usage: jig COMMAND\\n");
  for (const command of commands) console.log("  " + command.padEnd(12) + "A command.");
  process.exit(0);
}
if (!commands.includes(name)) process.exit(2);
if (rest[0] === "--help") {
  writeFileSync("work-marker", "x");
  writeFileSync(process.env.HOME + "/home-marker", "x");
  writeFileSync("../scratch-marker", "x");
  console.log("Runs " + name + "\\n");
  console.log("  --flag VALUE  A flag.");
  console.log("  NAME          ");
  process.exit(0);
}
console.log("seen " + [existsSync("work-marker"), existsSync(process.env.HOME + "/home-marker"), existsSync("../scratch-marker")].join(","));
console.error("Error: Unexpected option or subcommand: \`" + rest[0] + "\`.");
process.exit(2);
`;
      writeFileSync(join(repo, "plugin", "jig.ts"), source);
      release(repo, "v1.0.1", ["alpha"]);
      const [record] = await captureTags(repo, parity, ["v1.0.1"]);
      const alpha = record?.workflows.find((w) => w.id === "cli:alpha");
      expect(alpha?.refusal?.output).toContain("seen false,false,false");
    },
    120_000,
  );

  confinedTest(
    "the command fails on a problem and passes once the inventory maps the release",
    async () => {
      const { repo, parity } = fixtureRepo();
      editInventory(parity, (list) => {
        list.splice(
          list.findIndex((w) => w.id === "skill:one"),
          1,
        );
      });
      const blocked = capture(repo, parity, "--release", "v1.0.0");
      expectSpawnExit(blocked, 1, "unmapped skill");
      expect(blocked.stderr).toContain(
        "v1.0.0: skill:one is installed but has no parity entry, which blocks parity acceptance",
      );
      editInventory(parity, (list) =>
        list.push(
          mapped("skill:one", "/jig:one", ["<item> [--dry-run]"]) as Workflow,
        ),
      );
      expectSpawnExit(capture(repo, parity, "--check"), 0, "mapped");
      expectSpawnExit(
        capture(repo, parity, "--check", "--intervening"),
        2,
        "two modes",
      );
    },
    120_000,
  );
});
