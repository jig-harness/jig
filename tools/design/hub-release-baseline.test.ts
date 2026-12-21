import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { ReleaseRecord } from "./hub-parity/baseline.ts";
import {
  captureTags,
  checkReleases,
  uncapturedTags,
} from "./hub-parity/capture.ts";
import { type Workflow, verifyHubParity } from "./hub-parity/inventory.ts";
import { sha256 } from "./hub-parity/release.ts";
import { confinementSuite } from "../procedures/test-confinement.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const PARITY = join(REPO_ROOT, "design", "hub-parity");
const CAPTURE = join(import.meta.dir, "capture-hub-release.ts");
const FIXED_MS = "1767225600000";
const temps: string[] = [];
const { confinedTest } = await confinementSuite("hub release baseline");

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function editJson<T>(path: string, edit: (value: T) => void): void {
  const value = readJson<T>(path);
  edit(value);
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function copyParity(): string {
  const dir = temp("jig-hub-release-parity-");
  cpSync(PARITY, dir, { recursive: true });
  return dir;
}

const pinnedRecord = (dir: string): string => {
  const index = readJson<{ pinned: string }>(
    join(dir, "release-baseline.json"),
  );
  return join(dir, "releases", `${index.pinned}.json`);
};

const editInventory = (dir: string, edit: (list: Workflow[]) => void) =>
  editJson<{ workflows: Workflow[] }>(join(dir, "workflows.json"), (r) =>
    edit(r.workflows),
  );

describe("the recorded release baseline", () => {
  test("omitting an installed argument from the inventory blocks acceptance", () => {
    const dir = copyParity();
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === "cli:dispatch result");
      if (entry?.arguments)
        entry.arguments = entry.arguments.filter((a) => a !== "--until");
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining(
        'cli:dispatch result installs the argument "--until" its parity entry does not list, which blocks parity acceptance',
      ),
    );
  });

  test("an archived output edited without its digest fails", () => {
    const dir = copyParity();
    editJson<ReleaseRecord>(pinnedRecord(dir), (record) => {
      const status = record.workflows.find((w) => w.id === "cli:status");
      if (status) status.result.output += "\nedited";
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining(
        "cli:status's archived output does not match its digest",
      ),
    );
  });

  test("a command recorded as accepting an unknown argument fails", () => {
    const dir = copyParity();
    editJson<ReleaseRecord>(pinnedRecord(dir), (record) => {
      const gc = record.workflows.find((w) => w.id === "cli:gc");
      if (gc?.refusal) gc.refusal.exit = 0;
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining("cli:gc does not refuse an unknown argument"),
    );
  });

  test("a nonzero exit echoing the probe but not a parse refusal fails", () => {
    const dir = copyParity();
    editJson<ReleaseRecord>(pinnedRecord(dir), (record) => {
      const gc = record.workflows.find((w) => w.id === "cli:gc");
      if (gc?.refusal) {
        gc.refusal.exit = 2;
        gc.refusal.output = `accepted ${"--hub-parity-unknown-argument"}\nError: missing configuration`;
        gc.refusal.digest = sha256(gc.refusal.output);
      }
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining("cli:gc does not refuse an unknown argument"),
    );
  });

  test("a null refusal exit does not count as refusing the unknown argument", () => {
    const dir = copyParity();
    editJson<ReleaseRecord>(pinnedRecord(dir), (record) => {
      const gc = record.workflows.find((w) => w.id === "cli:gc");
      if (gc?.refusal) (gc.refusal as { exit: number | null }).exit = null;
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining("cli:gc does not refuse an unknown argument"),
    );
  });

  test("an argument no captured release installs fails", () => {
    const dir = copyParity();
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === "cli:budget");
      entry?.arguments?.push("--invented");
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'cli:budget: lists the argument "--invented" no captured release installs',
    );
  });

  test("a prose entry point that contains the installed name in a longer phrase fails", () => {
    const dir = copyParity();
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === "cli:dispatch result");
      if (entry) entry.entryPoint = "not jig dispatch result";
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining(
        'cli:dispatch result\'s entry point does not name the installed "jig dispatch result"',
      ),
    );
  });
});

const PLUGIN_FILES: Record<string, string> = {
  ".claude-plugin/marketplace.json": '{"name":"fixture"}',
  ".agents/plugins/marketplace.json": '{"name":"fixture"}',
  "plugin/gc/bunfig.toml": "# no preloads\n",
  "plugin/skills/one/SKILL.md":
    '---\nname: one\ndescription: Does one thing.\nargument-hint: "<item> [--dry-run]"\n---\n\n# One\n',
  "plugin/skills/one/__tests__/ignored.test.ts": "// test only\n",
  "plugin/agents/judge.md":
    "---\nname: judge\ndescription: Rules on a finding.\ntools: Read\n---\n",
  "plugin/AGENTS.md": "Development instructions.\n",
  "plugin/CLAUDE.md": "Development instructions.\n",
  "plugin/__tests__/ignored.test.ts": "// test only\n",
  "plugin/hooks/hooks.json": JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: "bun hooks/guard.ts",
              timeout: 5,
            },
          ],
        },
      ],
    },
  }),
  "plugin/hooks/codex-hooks.json": JSON.stringify({ hooks: {} }),
  "plugin/jig.ts": `const commands = JSON.parse(await Bun.file(import.meta.dir + "/commands.json").text());
const [name, ...rest] = process.argv.slice(2);
if (name === "--help") {
  console.log("Usage: jig COMMAND\\n");
  for (const command of commands) console.log("  " + command.padEnd(12) + "A command.");
  process.exit(0);
}
if (!commands.includes(name)) process.exit(2);
if (rest[0] === "--help") {
  console.log("Runs " + name + " at " + Date.now() + " in " + process.cwd() + " from " + import.meta.dir + "\\n");
  console.log("Called " + Date() + "\\n");
  console.log("  --flag VALUE  A flag.");
  console.log("  NAME          ");
  process.exit(0);
}
console.error("Error: Unexpected option or subcommand: \`" + rest[0] + "\`.");
process.exit(2);
`,
};

const mapped = (id: string, entryPoint: string, args: string[]) => ({
  id,
  entryPoint,
  inputs: "fixture",
  arguments: args,
  result: "fixture",
  failures: ["fixture"],
  duties: [],
  evidence: "fixture",
});

function git(repo: string, args: string[]): void {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0, `git ${args.join(" ")}`);
}

function release(repo: string, tag: string, commands: string[]): void {
  writeFileSync(
    join(repo, "plugin", "commands.json"),
    JSON.stringify(commands),
  );
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", tag]);
  git(repo, ["tag", tag]);
  git(repo, ["push", "-q", "origin", `refs/tags/${tag}`]);
}

/** A repository with one release of a small plugin, its release source, and an inventory that maps it. */
function fixtureRepo(): { repo: string; parity: string } {
  const repo = temp("jig-hub-release-repo-");
  const origin = temp("jig-hub-release-origin-");
  git(origin, ["init", "-q", "--bare"]);
  for (const [path, text] of Object.entries(PLUGIN_FILES)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, ["init", "-q"]);
  git(repo, ["remote", "add", "origin", origin]);
  release(repo, "v1.0.0", ["alpha"]);
  const parity = temp("jig-hub-release-parity-");
  writeFileSync(
    join(parity, "workflows.json"),
    JSON.stringify({
      workflows: [
        mapped("skill:one", "/jig:one", ["<item> [--dry-run]"]),
        mapped("agent:judge", "judge, the test agent", []),
        mapped("hook:guard", "PreToolUse hook", []),
        mapped("cli:alpha", "jig alpha", ["--flag", "NAME"]),
      ],
    }),
  );
  return { repo, parity };
}

function capture(
  repo: string,
  parity: string,
  ...mode: string[]
): ReturnType<typeof captureIn> {
  return captureIn(process.env, repo, parity, ...mode);
}

/** `capture` with the child's environment set. */
function captureIn(
  env: Record<string, string | undefined>,
  repo: string,
  parity: string,
  ...mode: string[]
) {
  const result = Bun.spawnSync(
    ["bun", CAPTURE, ...mode, "--repo", repo, "--parity", parity],
    { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("capturing a release", () => {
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
        readJson<ReleaseRecord>(join(parity, "releases", "v1.0.0.json")),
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
    "an intervening release with an unmapped workflow blocks acceptance until it is mapped",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha", "beta"]);

      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release after the last captured one is not captured",
        ),
      );

      await captureTags(repo, parity, uncapturedTags(repo, parity));
      expect(await checkReleases(repo, parity)).toEqual([
        "v1.0.1: cli:beta is installed but has no parity entry, which blocks parity acceptance",
      ]);

      editInventory(parity, (list) =>
        list.push(
          mapped("cli:beta", "jig beta", ["--flag", "NAME"]) as Workflow,
        ),
      );
      expect(await checkReleases(repo, parity)).toEqual([]);
      expect(
        readJson<{ pinned: string; releases: string[] }>(
          join(parity, "release-baseline.json"),
        ),
      ).toMatchObject({ pinned: "v1.0.0", releases: ["v1.0.0", "v1.0.1"] });
    },
    120_000,
  );

  confinedTest(
    "a changed observation needs an acknowledged change in its parity entry",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      const source = readFileSync(join(repo, "plugin", "jig.ts"), "utf8");
      writeFileSync(
        join(repo, "plugin", "jig.ts"),
        source.replace('"Runs "', '"Runs now "'),
      );
      release(repo, "v1.0.1", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1"]);
      const was = readJson<ReleaseRecord>(
        join(parity, "releases", "v1.0.0.json"),
      );
      const now = readJson<ReleaseRecord>(
        join(parity, "releases", "v1.0.1.json"),
      );
      const wasResult = was.workflows.find((w) => w.id === "cli:alpha")?.result
        .digest;
      const nowResult = now.workflows.find((w) => w.id === "cli:alpha")?.result
        .digest;
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: cli:alpha's result changed from v1.0.0 without an acknowledged change in its parity entry",
        ),
      );
      editInventory(parity, (list) => {
        const entry = list.find((w) => w.id === "cli:alpha");
        if (entry)
          entry.observedChanges = [
            {
              from: "v1.0.0",
              to: "v1.0.1",
              observation: "result",
              was: wasResult ?? null,
              now: nowResult ?? null,
              reason: "the alpha command's help now says its run time",
            },
          ];
      });
      expect(await checkReleases(repo, parity)).toEqual([]);
    },
    120_000,
  );

  confinedTest(
    "a recorded digest that no longer matches the release fails the check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      editJson<ReleaseRecord>(join(parity, "releases", "v1.0.0.json"), (r) => {
        r.digest = "0".repeat(64);
      });
      expect(await checkReleases(repo, parity)).toEqual([
        "v1.0.0: its digest changed",
      ]);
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
    "a tag that is not the next release, or no release tag, is refused",
    async () => {
      const { repo, parity } = fixtureRepo();
      release(repo, "v1.0.1", ["alpha"]);
      release(repo, "v1.0.2", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1"]);
      await expect(captureTags(repo, parity, ["v1.0.0"])).rejects.toThrow(
        "v1.0.0 is not the release after v1.0.1",
      );
      await expect(captureTags(repo, parity, ["HEAD"])).rejects.toThrow(
        "HEAD is not a release tag HEAD contains",
      );
      release(repo, "v1.0.3", ["alpha"]);
      await expect(captureTags(repo, parity, ["v1.0.3"])).rejects.toThrow(
        "capture v1.0.2 first",
      );
      expect(
        (await captureTags(repo, parity, ["v1.0.1"])).map((r) => r.tag),
      ).toEqual(["v1.0.1"]);
      expect(
        (await captureTags(repo, parity, uncapturedTags(repo, parity))).map(
          (r) => r.tag,
        ),
      ).toEqual(["v1.0.2", "v1.0.3"]);
    },
    120_000,
  );

  confinedTest(
    "a recapture that replaces an already captured release is refused",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      const original = readFileSync(
        join(parity, "releases", "v1.0.0.json"),
        "utf8",
      );
      const source = readFileSync(join(repo, "plugin", "jig.ts"), "utf8");
      writeFileSync(
        join(repo, "plugin", "jig.ts"),
        source.replace('"Runs "', '"Moved "'),
      );
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "move the tag"]);
      git(repo, ["tag", "-f", "v1.0.0"]);
      await expect(captureTags(repo, parity, ["v1.0.0"])).rejects.toThrow(
        "v1.0.0 is already captured; refusing to replace it",
      );
      expect(
        readFileSync(join(parity, "releases", "v1.0.0.json"), "utf8"),
      ).toBe(original);
    },
    120_000,
  );

  confinedTest(
    "an unreadable index stops the capture instead of being replaced",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      writeFileSync(join(parity, "release-baseline.json"), '{"pinned": 1}');
      release(repo, "v1.0.1", ["alpha"]);
      await expect(captureTags(repo, parity, ["v1.0.1"])).rejects.toThrow(
        "release-baseline.json is not a release index",
      );
      expect(readFileSync(join(parity, "release-baseline.json"), "utf8")).toBe(
        '{"pinned": 1}',
      );
    },
    120_000,
  );

  confinedTest(
    "an index that skips a release is refused even when all tags are present",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha"]);
      release(repo, "v1.0.2", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1", "v1.0.2"]);
      editJson<{ releases: string[] }>(
        join(parity, "release-baseline.json"),
        (index) => {
          index.releases = ["v1.0.0", "v1.0.2"];
        },
      );
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release before v1.0.2 is not captured",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a release the checkout has not fetched or merged fails the freshness check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha"]);
      git(repo, ["tag", "-d", "v1.0.1"]);
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release after the last captured one is not captured",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a checkout before a release's commit fails the freshness check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha"]);
      git(repo, ["reset", "-q", "--hard", "v1.0.0"]);
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release after the last captured one is not captured",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a release source that cannot be read fails the freshness check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      git(repo, ["remote", "remove", "origin"]);
      expect(await checkReleases(repo, parity)).toContain(
        "the release source is unknown: an origin remote or one remote is required",
      );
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
