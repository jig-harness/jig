/**
 * Single-product byte-for-byte parity against output recorded before the
 * multi-product change (#5883). Every scenario runs on a deterministic git
 * repository (fixed dates, author, committer) and compares stdout, stderr,
 * exit code and written file bytes with the committed baseline fixture.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pluginVersion } from "../../../../packages/harness/src/shared/plugin-version.ts";
import { checkReleasePullRequest } from "../../../../packages/harness/src/skills/changelog/release-pr.ts";
import { releaseWithoutAfterVersion } from "../../../../packages/harness/src/skills/changelog/release.ts";
import { runStatus } from "../../../../packages/harness/src/skills/changelog/status.ts";
import { runTag } from "../../../../packages/harness/src/skills/changelog/tag.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import {
  cleanEnv,
  gitAt,
  jigYaml,
  KEEP_CHANGELOG,
  resolvedFor,
  temporary,
  write,
} from "./scratch.ts";
import { changelog as tagChangelog, fake, passed } from "./tag-fixture.ts";

const SCRIPTS = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/changelog",
);
const FIXTURE_PATH = join(
  import.meta.dir,
  "fixtures/single-product-baseline.json",
);
const FIXED_DATE = "2026-01-15T12:00:00Z";
const FIXED_GIT = {
  GIT_AUTHOR_NAME: "Alex Author",
  GIT_AUTHOR_EMAIL: "alex@example.com",
  GIT_COMMITTER_NAME: "Alex Author",
  GIT_COMMITTER_EMAIL: "alex@example.com",
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
};

interface CommandOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface BaselineSnapshot {
  releaseDryRunJson: CommandOutput;
  releaseHuman: CommandOutput;
  releaseJson: CommandOutput & { changelog: string; manifest: string };
  releaseUnreleasedOnly: CommandOutput & { changelog: string };
  releaseEmpty: CommandOutput;
  tagText: CommandOutput;
  tagJson: CommandOutput;
  checkClean: CommandOutput;
  checkMissingNote: CommandOutput;
  checkOnBase: CommandOutput;
  statusText: CommandOutput;
  statusJson: CommandOutput;
  releasePrCleanCli: CommandOutput;
  releasePrFailCli: CommandOutput;
  releasePrCleanStruct: {
    findings: string[];
    reproduced: { version: string; date: string } | null;
  };
}

function detGit(root: string, ...args: string[]): string {
  return gitAt(root, FIXED_GIT, ...args);
}

function detRepo(files: Record<string, string>): string {
  const root = temporary("parity-");
  detGit(root, "init", "-q", "-b", "main");
  detGit(root, "config", "core.autocrlf", "false");
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  detGit(root, "add", "-A");
  detGit(root, "commit", "-qm", "base");
  return root;
}

function detCommit(
  root: string,
  files: Record<string, string>,
  subject: string,
): string {
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  detGit(root, "add", "-A");
  detGit(root, "commit", "-qm", subject);
  return detGit(root, "rev-parse", "HEAD").trim();
}

/** Normalize the dynamic plugin version so manifest bumps do not alter parity. */
function normalize(text: string): string {
  const v = pluginVersion();
  return v ? text.replaceAll(v, "<PLUGIN_VERSION>") : text;
}

function runCli(
  script: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): CommandOutput {
  const result = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd,
    env: cleanEnv({ JIG_HOME: temporary("parity-home-"), ...env }),
  });
  return {
    code: result.status,
    stdout: normalize(result.stdout),
    stderr: normalize(result.stderr),
  };
}

async function captureConsole(
  fn: () => number | Promise<number>,
): Promise<CommandOutput> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.join(" "));
  console.error = (...args: unknown[]) => err.push(args.join(" "));
  try {
    const code = await fn();
    return {
      code,
      stdout: normalize(out.join("\n")),
      stderr: normalize(err.join("\n")),
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function singleProductRepo(extraNotes: Record<string, string> = {}): string {
  return detRepo({
    "CHANGELOG.md": KEEP_CHANGELOG,
    "package.json": '{\n  "name": "p",\n  "version": "1.2.0"\n}\n',
    "src/x.ts": "export const x = 1;\n",
    ".config/jig.yaml": jigYaml(
      "  file: CHANGELOG.md\n  release_paths: [src/]",
    ),
    ...extraNotes,
  });
}

async function collectAll(): Promise<BaselineSnapshot> {
  const note =
    "---\nrelease: minor\n---\n\nSummary line.\n\n### Added\n\n- Added a feature.\n";
  const unreleasedNote = "### Changed\n\n- Clarified a guide.\n";

  // 1. Release step
  const rDry = singleProductRepo({ "changes/a.md": note });
  const releaseDryRunJson = runCli(
    "release.ts",
    ["--dry-run", "--json", "--date", "2026-02-03"],
    rDry,
  );

  const rHuman = singleProductRepo({ "changes/a.md": note });
  const releaseHuman = runCli("release.ts", ["--date", "2026-02-03"], rHuman);

  const rJson = singleProductRepo({ "changes/a.md": note });
  const rJsonOut = runCli(
    "release.ts",
    ["--json", "--date", "2026-02-03"],
    rJson,
  );
  const releaseJson = {
    ...rJsonOut,
    changelog: readFileSync(join(rJson, "CHANGELOG.md"), "utf8"),
    manifest: readFileSync(join(rJson, "package.json"), "utf8"),
  };

  const rUnrel = singleProductRepo({ "changes/u.md": unreleasedNote });
  const rUnrelOut = runCli(
    "release.ts",
    ["--json", "--date", "2026-02-03"],
    rUnrel,
  );
  const releaseUnreleasedOnly = {
    ...rUnrelOut,
    changelog: readFileSync(join(rUnrel, "CHANGELOG.md"), "utf8"),
  };

  const rEmpty = singleProductRepo();
  const releaseEmpty = runCli(
    "release.ts",
    ["--json", "--date", "2026-02-03"],
    rEmpty,
  );

  // 2. Tag plan
  const tagDir = detRepo({
    "CHANGELOG.md": tagChangelog("1.2.0"),
    ".config/jig.yaml": jigYaml(
      "  file: CHANGELOG.md\n  version: { tags: true }",
    ),
  });
  const sha130 = detCommit(
    tagDir,
    { "CHANGELOG.md": tagChangelog("1.3.0", "1.2.0") },
    "chore(release): 1.3.0",
  );
  detGit(tagDir, "update-ref", "refs/remotes/origin/main", "HEAD");
  const hosting = fake({ [sha130]: [passed("test")] });
  const tagEnv = { JIG_HOME: temporary("parity-tag-") };
  const tagSources = { hosting, tags: () => new Set(["v1.2.0"]) };
  const tagText = await captureConsole(() =>
    runTag(tagDir, { json: false, rerun: false }, tagEnv, tagSources),
  );
  const tagJson = await captureConsole(() =>
    runTag(tagDir, { json: true, rerun: false }, tagEnv, tagSources),
  );

  // 3. Check
  const cClean = singleProductRepo();
  detGit(cClean, "checkout", "-qb", "feat/clean");
  detCommit(
    cClean,
    { "src/x.ts": "export const x = 2;\n", "changes/a.md": note },
    "feat: change",
  );
  const checkClean = runCli("check.ts", ["--base", "main"], cClean);

  const cMiss = singleProductRepo();
  detGit(cMiss, "checkout", "-qb", "feat/missing");
  detCommit(cMiss, { "src/x.ts": "export const x = 2;\n" }, "feat: no note");
  const checkMissingNote = runCli("check.ts", ["--base", "main"], cMiss);

  const cBase = singleProductRepo({ "changes/a.md": note });
  const checkOnBase = runCli("check.ts", ["--base", "main"], cBase);

  // 4. Status
  const sDir = detRepo({
    "CHANGELOG.md": tagChangelog("1.2.0"),
    "changes/a.md": note,
    "changes/u.md": unreleasedNote,
    ".config/jig.yaml": jigYaml(
      "  file: CHANGELOG.md\n  version: { tags: true }",
    ),
  });
  detGit(sDir, "update-ref", "refs/remotes/origin/main", "HEAD");
  const statusEnv = { JIG_HOME: temporary("parity-status-") };
  const statusHosting = fake({});
  const statusTags = () => new Set(["v1.2.0"]);
  const statusText = await captureConsole(() =>
    runStatus(sDir, false, statusEnv, statusHosting, statusTags),
  );
  const statusJson = await captureConsole(() =>
    runStatus(sDir, true, statusEnv, statusHosting, statusTags),
  );

  // 5. Release pull request
  const prRepo = () =>
    detRepo({
      "CHANGELOG.md": KEEP_CHANGELOG,
      "package.json": '{\n  "name": "p",\n  "version": "1.2.0"\n}\n',
      "changes/a.md": note,
      "src/x.ts": "export const x = 1;\n",
      ".config/jig.yaml": jigYaml(
        "  file: CHANGELOG.md\n  release_paths: [src/]\n  release:\n    push: pull-request",
      ),
    });

  const prClean = prRepo();
  detGit(prClean, "checkout", "-qb", "changelog-release");
  releaseWithoutAfterVersion({
    ...resolvedFor(prClean, {
      release_paths: ["src/"],
      release: { push: "pull-request" },
    }),
    date: "2026-02-03",
  });
  detCommit(prClean, {}, "chore(release): 1.3.0");
  const releasePrCleanCli = runCli(
    "check.ts",
    ["--base", "main", "--head-ref", "changelog-release"],
    prClean,
  );
  const releasePrCleanStruct = checkReleasePullRequest(
    prClean,
    "main",
    "2026-02-04",
  );

  const prFail = prRepo();
  detGit(prFail, "checkout", "-qb", "changelog-release");
  releaseWithoutAfterVersion({
    ...resolvedFor(prFail, {
      release_paths: ["src/"],
      release: { push: "pull-request" },
    }),
    date: "2026-02-03",
  });
  detCommit(
    prFail,
    { "src/x.ts": "export const x = 99;\n" },
    "chore(release): 1.3.0",
  );
  const releasePrFailCli = runCli(
    "check.ts",
    ["--base", "main", "--head-ref", "changelog-release"],
    prFail,
  );

  return {
    releaseDryRunJson,
    releaseHuman,
    releaseJson,
    releaseUnreleasedOnly,
    releaseEmpty,
    tagText,
    tagJson,
    checkClean,
    checkMissingNote,
    checkOnBase,
    statusText,
    statusJson,
    releasePrCleanCli,
    releasePrFailCli,
    releasePrCleanStruct,
  };
}

function normalizeShas(value: unknown): unknown {
  if (typeof value === "string")
    return value
      .replace(/\b[0-9a-f]{40}\b/g, "<SHA40>")
      .replace(/(\bv\d+\.\d+\.\d+\s+\w+\s+)[0-9a-f]{12}\b/g, "$1<SHA12>");
  if (Array.isArray(value)) return value.map(normalizeShas);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, normalizeShas(v)]),
    );
  return value;
}

describe("single-product byte-for-byte parity with pre-change recorded baseline", () => {
  test("release, tag, check, status and release-PR match recorded baseline byte for byte", async () => {
    const actual = await collectAll();
    const recorded = JSON.parse(
      readFileSync(FIXTURE_PATH, "utf8"),
    ) as BaselineSnapshot;
    for (const key of Object.keys(recorded) as (keyof BaselineSnapshot)[]) {
      expect(normalizeShas(actual[key]), `mismatch in ${key}`).toEqual(
        normalizeShas(recorded[key]),
      );
    }
  });

  test("single-product lint.ts and consumer-actions-record.ts keep exact output format", () => {
    const repo = detRepo({
      "package.json": `${JSON.stringify({ name: "demo", version: "1.2.3" }, null, 2)}\n`,
      ".config/jig.yaml": [
        "changelog:",
        "  file: CHANGELOG.md",
        "  format: keep-a-changelog",
        "  consumer_actions: true",
        "  consumer_actions_record: consumer-actions.json",
      ].join("\n"),
      "CHANGELOG.md": [
        "# Changelog",
        "",
        "All notable changes to this project will be documented in this file.",
        "",
        "The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),",
        "and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).",
        "",
        "## [Unreleased]",
        "",
        "## [1.2.3] - 2026-01-10",
        "",
        "### Added",
        "",
        "- Initial release.",
        "",
        "[Unreleased]: https://github.com/example/demo/compare/v1.2.3...HEAD",
        "[1.2.3]: https://github.com/example/demo/releases/tag/v1.2.3",
        "",
      ].join("\n"),
      "consumer-actions.json": "{}\n",
    });
    detGit(repo, "tag", "v1.2.3");
    const lintText = runCli("lint.ts", [], repo);
    expect(lintText.code).toBe(0);
    expect(lintText.stderr).toBe("");
    expect(lintText.stdout).toBe(
      "jig changelog lint (plugin <PLUGIN_VERSION>)\nchangelog lint: OK — CHANGELOG.md follows Keep a Changelog 1.1.0's rules\n",
    );
    const lintJson = runCli("lint.ts", ["--json"], repo);
    expect(lintJson.code).toBe(0);
    expect(JSON.parse(lintJson.stdout)).toEqual({
      plugin: "<PLUGIN_VERSION>",
      configured: true,
      format: "keep-a-changelog",
      file: "CHANGELOG.md",
      findings: [],
      unchecked: null,
    });
    const recWrite = runCli("consumer-actions-record.ts", ["--write"], repo);
    expect(recWrite.code).toBe(0);
    expect(recWrite.stderr).toBe("");
    expect(recWrite.stdout).toBe(
      "jig changelog consumer-actions-record (plugin <PLUGIN_VERSION>)\nconsumer-actions record: wrote consumer-actions.json from CHANGELOG.md\n",
    );
    const recCheck = runCli("consumer-actions-record.ts", ["--check"], repo);
    expect(recCheck.code).toBe(0);
    expect(recCheck.stderr).toBe("");
    expect(recCheck.stdout).toBe(
      "jig changelog consumer-actions-record (plugin <PLUGIN_VERSION>)\nconsumer-actions record: consumer-actions.json is what CHANGELOG.md derives\n",
    );
  });
});
