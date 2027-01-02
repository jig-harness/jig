import { requireUnshimmedGit } from "../lib/test-helpers/unshimmed-git.ts";
import { expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../plugin/shared/guarded-git-spawn.ts";
import { writeWorkingArtifact } from "../tools/plugin/artifact.ts";
import { checkPlugin, linkFindings, manifestFindings } from "./check-plugin.ts";

const root = resolve(import.meta.dir, "..");
const FILES = [
  "plugin/.claude-plugin/plugin.json",
  "plugin/.codex-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
  ".agents/plugins/marketplace.json",
];

/** The repository's own four files, parsed, for a test to change. */
function files(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    FILES.map((file) => [
      file,
      JSON.parse(readFileSync(join(root, file), "utf8")) as Record<
        string,
        unknown
      >,
    ]),
  );
}

test("the repository's manifests and marketplaces agree", () => {
  expect(manifestFindings(files())).toEqual([]);
});

test("every relative link in the installed plugin's Markdown resolves inside it", () => {
  const out = mkdtempSync(join(tmpdir(), "jig-plugin-links-"));
  try {
    const written = writeWorkingArtifact(root, out);
    expect(linkFindings(out, written)).toEqual([]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a link out of the plugin is a finding, unless it is a URL or in a template", () => {
  const out = mkdtempSync(join(tmpdir(), "jig-plugin-links-"));
  try {
    const docs: Record<string, string> = {
      "plugin/README.md":
        "[g](../GLOSSARY.md) [s](skills/x/SKILL.md#a) [u](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) [h](#here)\n",
      "plugin/skills/x/SKILL.md":
        "[r](../../README.md) [m](../../../mise.toml)\n",
      "plugin/skills/x/templates/t.md": "[c](../../../../CONTRIBUTING.md)\n",
    };
    for (const [path, text] of Object.entries(docs)) {
      mkdirSync(dirname(join(out, path)), { recursive: true });
      writeFileSync(join(out, path), text);
    }
    const found = linkFindings(out, Object.keys(docs)).map(
      (f) => `${f.file}: ${f.problem}`,
    );
    expect(found).toEqual([
      "plugin/README.md: the link to ../GLOSSARY.md resolves to nothing the installed plugin holds",
      "plugin/skills/x/SKILL.md: the link to ../../../mise.toml resolves to nothing the installed plugin holds",
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("every way Markdown spells a link is read, and only links are", () => {
  const out = mkdtempSync(join(tmpdir(), "jig-plugin-links-"));
  try {
    const docs: Record<string, string> = {
      "plugin/README.md": [
        '[c](CONFIGURATION.md "Reference") [a](<CONFIGURATION.md>) [p](<a (b).md>)',
        "`[x](../nope.md)` and ``[y](../nope.md)``",
        "```md",
        "[z](../nope.md)",
        "```",
        "~~~",
        "[w](../nope.md)",
        "~~~",
        "[g](<../GLOSSARY.md>) [r][ref] [m](../.claude-plugin/marketplace.json)",
        "[l](linked/SKILL.md)",
        "",
        '[ref]: ../CONTRIBUTING.md "Contributing"',
        "[ok]: <CONFIGURATION.md>",
        "",
      ].join("\n"),
      "plugin/CONFIGURATION.md": "",
      "plugin/a (b).md": "",
    };
    for (const [path, text] of Object.entries(docs)) {
      mkdirSync(dirname(join(out, path)), { recursive: true });
      writeFileSync(join(out, path), text);
    }
    mkdirSync(join(out, ".claude-plugin"));
    writeFileSync(join(out, ".claude-plugin/marketplace.json"), "{}");
    mkdirSync(join(out, "elsewhere"));
    writeFileSync(join(out, "elsewhere/SKILL.md"), "");
    symlinkSync(join(out, "elsewhere"), join(out, "plugin/linked"));
    const found = linkFindings(out, ["plugin/README.md"]).map(
      (f) => `${f.line}: ${f.problem}`,
    );
    expect(found).toEqual([
      "9: the link to ../GLOSSARY.md resolves to nothing the installed plugin holds",
      "9: the link to ../.claude-plugin/marketplace.json resolves to nothing the installed plugin holds",
      "10: the link to linked/SKILL.md resolves to nothing the installed plugin holds",
      "12: the link to ../CONTRIBUTING.md resolves to nothing the installed plugin holds",
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a manifest that differs from the other in a shared field is a finding", () => {
  const changed = files();
  (
    changed["plugin/.codex-plugin/plugin.json"] as Record<string, unknown>
  ).version = "9.9.9";
  const findings = manifestFindings(changed);
  expect(findings.map((f) => f.problem)).toEqual([
    '"version" differs from plugin/.claude-plugin/plugin.json',
  ]);
  expect(findings[0]?.file).toBe("plugin/.codex-plugin/plugin.json");
});

test("a renamed plugin or marketplace is a finding", () => {
  const changed = files();
  for (const file of [
    "plugin/.claude-plugin/plugin.json",
    "plugin/.codex-plugin/plugin.json",
  ])
    (changed[file] as Record<string, unknown>).name = "jig2";
  (changed[".claude-plugin/marketplace.json"] as Record<string, unknown>).name =
    "jig2";
  const problems = manifestFindings(changed).map(
    (f) => `${f.file}: ${f.problem}`,
  );
  expect(problems).toContain(
    'plugin/.claude-plugin/plugin.json: the plugin is named "jig2", not "jig"',
  );
  expect(problems).toContain(
    'plugin/.codex-plugin/plugin.json: the plugin is named "jig2", not "jig"',
  );
  expect(problems).toContain(
    '.claude-plugin/marketplace.json: the marketplace is named "jig2", not "jig"',
  );
});

test("a marketplace listing another source or a second plugin is a finding", () => {
  const changed = files();
  const codex = changed[".agents/plugins/marketplace.json"] as {
    plugins: Record<string, unknown>[];
  };
  codex.plugins = [{ ...codex.plugins[0], source: "./elsewhere" }];
  const claude = changed[".claude-plugin/marketplace.json"] as {
    plugins: Record<string, unknown>[];
  };
  claude.plugins = [...claude.plugins, { name: "other", source: "./other" }];
  expect(manifestFindings(changed).map((f) => f.file)).toEqual([
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
  ]);
});

test("a version that is neither the development one nor major.minor.patch is a finding", () => {
  const changed = files();
  for (const file of [
    "plugin/.claude-plugin/plugin.json",
    "plugin/.codex-plugin/plugin.json",
  ])
    (changed[file] as Record<string, unknown>).version = "next";
  expect(manifestFindings(changed).map((f) => f.problem)).toEqual([
    'version "next" is neither 0.0.0-dev nor major.minor.patch',
    'version "next" is neither 0.0.0-dev nor major.minor.patch',
  ]);
});

/** A `PATH` for a child whose stubs run beside Bun, git and `rm`. */
function stubPath(bin: string): string {
  const git = requireUnshimmedGit();
  const rm = Bun.which("rm") ?? "/bin/rm";
  return [bin, dirname(process.execPath), dirname(git), dirname(rm)].join(
    delimiter,
  );
}

/**
 * Run the gate in a child whose `PATH` holds a stub `claude` script or none,
 * beside Bun, git and `rm`.
 */
function runGateWithScript(
  script: string | null,
  env: Record<string, string> = {},
  repository = root,
): { status: number | null; stdout: string; stderr: string } {
  const bin = mkdtempSync(join(tmpdir(), "jig-check-plugin-"));
  try {
    if (script !== null)
      writeFileSync(join(bin, "claude"), script, { mode: 0o755 });
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts/check-plugin.ts"), repository],
      {
        env: {
          ...withoutLeakyGitEnv(),
          GITHUB_ACTIONS: "",
          JIG_REQUIRE_CLAUDE: "",
          ...env,
          PATH: stubPath(bin),
        },
        timeout: 60_000,
      },
    );
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

/**
 * Run the gate in a child whose `PATH` holds a stub `claude` (exiting
 * `stubExit`) or none.
 */
function runGate(
  stubExit: number | null,
  env: Record<string, string> = {},
  repository = root,
): { status: number | null; stdout: string; stderr: string } {
  return runGateWithScript(
    stubExit === null
      ? null
      : `#!/bin/sh\necho "stub validator: $*"\nexit ${stubExit}\n`,
    env,
    repository,
  );
}

test.skipIf(process.platform === "win32")(
  "without claude the validator is skipped, unless JIG_REQUIRE_CLAUDE=1",
  () => {
    const skipped = runGate(null);
    expectSpawnExit({ ...skipped, exitCode: skipped.status }, 0);
    expect(skipped.stderr).toContain("claude is not on PATH");
    const required = runGate(null, { JIG_REQUIRE_CLAUDE: "1" });
    expectSpawnExit({ ...required, exitCode: required.status }, 2);
    expect(required.stderr).toContain("JIG_REQUIRE_CLAUDE=1 demands");
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a validator that fails on the artifact is a finding",
  () => {
    const failed = runGate(1);
    expectSpawnExit({ ...failed, exitCode: failed.status }, 1);
    expect(failed.stderr).toContain(
      "claude plugin validate --strict fails as installed",
    );
    const passed = runGate(0);
    expectSpawnExit({ ...passed, exitCode: passed.status }, 0);
    expect(passed.stdout).toContain("passes on the artifact");
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "the plugin gate refuses moved commands and executable skill files in the artifact",
  () => {
    const repo = mkdtempSync(join(tmpdir(), "jig-plugin-layout-"));
    const skill = "plugin/skills/future";
    const forbidden = {
      "plugin/budget/main.ts": "",
      "plugin/jig.ts": "",
      "plugin/runtime/harness.ts": "",
      "plugin/shared/conflicts/replay.ts": "",
      [`${skill}/scripts/entry`]: "",
      [`${skill}/lib/task.md`]: "",
      [`${skill}/run.mjs`]: "",
      [`${skill}/references/task.php`]: "<?php echo 1;",
      [`${skill}/references/task.pm`]: "package Task; 1;",
      [`${skill}/templates/task`]: "print(1)\n",
      [`${skill}/references/task.md`]: "#!/bin/sh\nexit 0\n",
      [`${skill}/references/executable.txt`]: "exit 0\n",
    };
    const write = (file: string, text: string, mode = 0o644) => {
      const path = join(repo, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, { mode });
    };
    try {
      expectSpawnExit(
        Bun.spawnSync([requireUnshimmedGit(), "init", "-q", repo], {
          env: withoutLeakyGitEnv(),
        }),
        0,
      );
      for (const file of FILES)
        write(file, readFileSync(join(root, file), "utf8"));
      write(`${skill}/SKILL.md`, "# Future");
      write(`${skill}/references/lib/example.md`, "# An ordinary reference");
      write(`${skill}/templates/notes.txt`, "An ordinary template");
      write(`${skill}/templates/Containerfile`, "FROM scratch");
      write(`${skill}/templates/settings.toml`, 'mode = "example"');
      write(`${skill}/references/example.csv`, "name,value\nexample,1\n");
      write(
        `${skill}/references/example.svg`,
        '<svg xmlns="http://www.w3.org/2000/svg"/>',
      );
      write(`${skill}/__tests__/run.ts`, "throw 1;");
      const clean = runGate(0, {}, repo);
      expectSpawnExit({ ...clean, exitCode: clean.status }, 0);

      for (const [file, text] of Object.entries(forbidden)) {
        const mode = file.endsWith("/executable.txt") ? 0o755 : 0o644;
        write(file, text, mode);
      }
      const external = "plugin/runtime/future.ts";
      const aliased = "plugin/runtime/aliased.ts";
      const meta = "plugin/runtime/meta.ts";
      const malformed = "plugin/runtime/malformed.ts";
      write(
        meta,
        'const root = import.meta; root.require("../../packages/harness/src/main.ts");',
      );
      write(malformed, "import {");
      write(
        aliased,
        'const load = require; load("../../packages/harness/src/main.ts");',
      );
      write(external, 'export * from "../../packages/harness/src/main.ts";');
      write("packages/harness/src/main.ts", "export const entry = 1;");
      const result = runGate(0, {}, repo);
      expectSpawnExit({ ...result, exitCode: result.status }, 1);
      const paths = result.stderr.match(/^plugin\/[^:]+(?=:)/gm) ?? [];
      expect([...paths].sort()).toEqual(
        [...Object.keys(forbidden), external, aliased, meta, malformed].sort(),
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  },
  60_000,
);

/** Serialize async slots so a self-removing stub runs first and the sibling gets ENOENT. */
function serialSlot(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

async function runWithClaudeStub(script: string): Promise<{
  code: number;
  stderr: string;
  warnings: string;
}> {
  const bin = mkdtempSync(join(tmpdir(), "jig-check-plugin-vanish-"));
  const errors: string[] = [];
  const warnings: string[] = [];
  const errSpy = spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map(String).join(" "));
  });
  const warnSpy = spyOn(console, "warn").mockImplementation((...args) => {
    warnings.push(args.map(String).join(" "));
  });
  const logSpy = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    writeFileSync(join(bin, "claude"), script, { mode: 0o755 });
    const env = {
      ...withoutLeakyGitEnv(),
      GITHUB_ACTIONS: "",
      JIG_REQUIRE_CLAUDE: "",
      PATH: stubPath(bin),
    };
    const code = await checkPlugin(root, env, { withSlot: serialSlot() });
    return {
      code,
      stderr: errors.join("\n"),
      warnings: warnings.join("\n"),
    };
  } finally {
    errSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
    rmSync(bin, { recursive: true, force: true });
  }
}

async function runWithVanishingClaude(exitCode: number): Promise<{
  code: number;
  stderr: string;
  warnings: string;
}> {
  return runWithClaudeStub(
    `#!/bin/sh\nrm -f "$0"\necho "vanishing validator: $*"\nexit ${exitCode}\n`,
  );
}

test.skipIf(process.platform === "win32")(
  "mixed validator results surface findings and fail closed when claude disappears mid-run",
  async () => {
    const withFinding = await runWithVanishingClaude(1);
    expect(withFinding.code).toBe(1);
    expect(withFinding.stderr).toContain(
      "claude plugin validate --strict fails as installed",
    );
    expect(withFinding.stderr).toContain("vanishing validator:");
    expect(withFinding.stderr).toContain(
      "claude could not be started for plugin after running for another target",
    );
    expect(withFinding.warnings).not.toContain("claude is not on PATH");

    const afterPass = await runWithVanishingClaude(0);
    expect(afterPass.code).toBe(2);
    expect(afterPass.stderr).toContain(
      "claude could not be started for plugin after running for another target",
    );
    expect(afterPass.warnings).not.toContain("claude is not on PATH");
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a validator tree the command kills before reporting is not a plugin finding",
  () => {
    const result = runGateWithScript("#!/bin/sh\nkill -KILL $PPID\nexit 0\n");
    expectSpawnExit({ ...result, exitCode: result.status }, 2);
    expect(result.stderr).not.toContain(
      "claude plugin validate --strict fails as installed",
    );
    expect(result.stderr).toContain("ended without reporting its exit status");
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a validator failure keeps the sibling validator's finding",
  async () => {
    const result = await runWithClaudeStub(
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *"/plugin") kill -KILL $PPID ;;',
        '  *) echo "stub validator: $*"; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "claude plugin validate --strict fails as installed",
    );
    expect(result.stderr).toContain(
      "claude plugin validate --strict could not run:",
    );
    expect(result.stderr).toContain("ended without reporting its exit status");
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a validator failure also reports that the sibling validator could not start",
  async () => {
    const result = await runWithClaudeStub(
      '#!/bin/sh\nrm -f "$0"\nkill -KILL $PPID\n',
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("ended without reporting its exit status");
    expect(result.stderr).toContain("claude could not be started for plugin");
    expect(result.warnings).not.toContain("claude is not on PATH");
  },
  60_000,
);
