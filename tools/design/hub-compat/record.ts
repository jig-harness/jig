#!/usr/bin/env bun
// Scope: stores a release's (or baseline's) hub-machine wire contract copy
// under `packages/protocol/compatibility/releases/`. Reads directly from this
// checkout or from a git commit in a temporary worktree — never from a running
// hub.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import {
  type ContractSnapshot,
  HubCompatError,
  type SnapshotKind,
} from "./types.ts";
import { parsePlainDate, validateSnapshot } from "./window.ts";

const GIT = Bun.which("git", { PATH: "/usr/bin:/bin" }) ?? "git";
const USAGE =
  "usage: bun tools/design/hub-compat/record.ts --id <release-id> [--date <YYYY-MM-DD>] [--kind release|baseline] [--commit <rev>] [--out-dir <dir>] [--force]";

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_REV_RE = /^[A-Za-z0-9._/^~@{}:-]+$/;

function assertSafeGitRev(rev: string): void {
  if (rev.startsWith("-") || !SAFE_REV_RE.test(rev)) {
    throw new HubCompatError(`invalid git revision "${rev}"`);
  }
}

function assertCleanWorkingTree(root: string): void {
  const status = gitOutput(root, ["status", "--porcelain"]);
  if (status.length > 0) {
    throw new HubCompatError(
      "working tree has uncommitted changes; commit them first or pass --commit <rev> so the stored copy matches its recorded SHA",
    );
  }
}

export interface RecordOptions {
  readonly id: string;
  readonly kind?: SnapshotKind;
  readonly releasedAt?: string;
  readonly commit?: string;
  readonly outDir?: string;
  readonly force?: boolean;
}

function formatJsonFile(filePath: string): void {
  const toolRoot = resolve(import.meta.dir, "..", "..", "..");
  const manifest = Bun.resolveSync("@biomejs/biome/package.json", toolRoot);
  const bin = join(dirname(manifest), "bin", "biome");
  const run = spawnSync(
    process.execPath,
    [bin, "format", "--write", filePath],
    { cwd: toolRoot, encoding: "utf8", timeout: 30_000 },
  );
  if (run.error !== undefined || run.status !== 0) {
    throw new HubCompatError(
      `biome format failed on ${filePath}: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
    );
  }
}

function gitOutput(root: string, args: string[]): string {
  const run = spawnSync(GIT, ["-C", root, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error !== undefined || run.status !== 0) {
    throw new HubCompatError(
      `git ${args.join(" ")} failed: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
    );
  }
  return run.stdout.trim();
}

function commitInfo(root: string, rev: string): { sha: string; date: string } {
  assertSafeGitRev(rev);
  const out = gitOutput(root, [
    "show",
    "-s",
    "--format=%H%n%cd",
    "--date=format-local:%Y-%m-%d",
    "--end-of-options",
    rev,
    "--",
  ]);
  const [sha, date] = out.split("\n");
  if (!sha || !date) {
    throw new HubCompatError(`could not resolve commit info for ${rev}`);
  }
  return { sha, date };
}

function commitUtcDate(
  root: string,
  rev: string,
): { sha: string; date: string } {
  assertSafeGitRev(rev);
  const run = spawnSync(
    GIT,
    [
      "-C",
      root,
      "show",
      "-s",
      "--format=%H%n%cd",
      "--date=format-local:%Y-%m-%d",
      "--end-of-options",
      rev,
      "--",
    ],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, TZ: "UTC" } },
  );
  if (run.error !== undefined || run.status !== 0) {
    return commitInfo(root, rev);
  }
  const [sha, date] = run.stdout.trim().split("\n");
  if (!sha || !date) return commitInfo(root, rev);
  return { sha, date };
}

function runWorktreeExtractor(
  root: string,
  wtDir: string,
  rev: string,
  meta: { id: string; kind: SnapshotKind; commit: string; releasedAt: string },
): ContractSnapshot {
  const helperPath = join(import.meta.dir, "extract-from-worktree.ts");
  const run = spawnSync(
    process.execPath,
    [
      helperPath,
      "--worktree",
      wtDir,
      "--id",
      meta.id,
      "--kind",
      meta.kind,
      "--commit",
      meta.commit,
      "--date",
      meta.releasedAt,
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (run.error !== undefined || run.status !== 0) {
    const detail =
      run.error?.message ?? (run.stderr || `exit ${run.status}`).trim();
    throw new HubCompatError(
      `extracting contract from commit ${rev} failed: ${detail}`,
    );
  }
  const validated = validateSnapshot(JSON.parse(run.stdout), `commit ${rev}`);
  if (validated.snapshot === undefined) {
    throw new HubCompatError(
      validated.error ?? `invalid snapshot from commit ${rev}`,
    );
  }
  return validated.snapshot;
}

function linkNodeModules(root: string, wtDir: string): void {
  const rootNodeModules = join(root, "node_modules");
  const wtNodeModules = join(wtDir, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
    symlinkSync(rootNodeModules, wtNodeModules, "dir");
  }
}

function prepareWorktreeProtocol(wtDir: string, rev: string): void {
  const genScript = join(
    wtDir,
    "packages",
    "protocol",
    "scripts",
    "generate.ts",
  );
  const genEntry = join(
    wtDir,
    "packages",
    "protocol",
    "generated",
    "contract",
    "index.ts",
  );
  if (!existsSync(genScript) || existsSync(genEntry)) return;
  const run = spawnSync(process.execPath, [genScript], {
    cwd: join(wtDir, "packages", "protocol"),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error !== undefined || run.status !== 0) {
    const detail =
      run.error?.message ?? (run.stderr || `exit ${run.status}`).trim();
    throw new HubCompatError(
      `generating protocol artifacts in worktree for ${rev} failed: ${detail}`,
    );
  }
}

function extractFromGitCommit(
  root: string,
  rev: string,
  meta: { id: string; kind: SnapshotKind; commit: string; releasedAt: string },
): ContractSnapshot {
  const wtDir = mkdtempSync(join(tmpdir(), "jig-hub-compat-git-"));
  try {
    gitOutput(root, ["worktree", "add", "--detach", wtDir, rev]);
    linkNodeModules(root, wtDir);
    prepareWorktreeProtocol(wtDir, rev);
    return runWorktreeExtractor(root, wtDir, rev, meta);
  } finally {
    spawnSync(GIT, ["-C", root, "worktree", "remove", "--force", wtDir], {
      encoding: "utf8",
      timeout: 60_000,
    });
    rmSync(wtDir, { recursive: true, force: true });
  }
}

export function recordReleaseSnapshot(
  root: string,
  options: RecordOptions,
): { path: string; snapshot: ContractSnapshot } {
  const id = options.id;
  if (!ID_RE.test(id)) {
    throw new HubCompatError(
      `invalid release id "${id}": must match ${ID_RE.source}`,
    );
  }
  const kind: SnapshotKind = options.kind ?? "release";
  if (options.commit === undefined) assertCleanWorkingTree(root);
  const rev = options.commit ?? "HEAD";
  const info = commitUtcDate(root, rev);
  const releasedAt =
    options.releasedAt ??
    (options.commit ? info.date : Temporal.Now.plainDateISO("UTC").toString());
  if (parsePlainDate(releasedAt) === undefined) {
    throw new HubCompatError(
      `invalid date "${releasedAt}": expected YYYY-MM-DD`,
    );
  }
  const outDir =
    options.outDir ??
    join(root, "packages", "protocol", "compatibility", "releases");
  const fileName = kind === "baseline" ? `baseline-${id}.json` : `${id}.json`;
  const outPath = join(outDir, fileName);
  if (existsSync(outPath) && !options.force) {
    throw new HubCompatError(
      `snapshot already exists at ${outPath}; pass --force to overwrite`,
    );
  }

  const meta = { id, kind, commit: info.sha, releasedAt };
  const snapshot = options.commit
    ? extractFromGitCommit(root, info.sha, meta)
    : extractCurrentSnapshot(meta);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  formatJsonFile(outPath);
  return { path: outPath, snapshot };
}

function parseRecordCli():
  | { root: string; options: RecordOptions }
  | undefined {
  const { values } = strictOptions(
    {
      args: process.argv.slice(2),
      options: {
        root: { type: "string" },
        id: { type: "string" },
        date: { type: "string" },
        kind: { type: "string" },
        commit: { type: "string" },
        "out-dir": { type: "string" },
        force: { type: "boolean" },
      },
    },
    USAGE,
  );
  if (!values.id) {
    console.error(`missing --id\n${USAGE}`);
    return undefined;
  }
  const kind = values.kind ?? "release";
  if (kind !== "release" && kind !== "baseline") {
    console.error(`--kind must be "release" or "baseline"\n${USAGE}`);
    return undefined;
  }
  return {
    root: resolve(values.root ?? join(import.meta.dir, "..", "..", "..")),
    options: {
      id: values.id,
      kind,
      ...(values.date !== undefined ? { releasedAt: values.date } : {}),
      ...(values.commit !== undefined ? { commit: values.commit } : {}),
      ...(values["out-dir"] !== undefined
        ? { outDir: resolve(values["out-dir"]) }
        : {}),
      ...(values.force !== undefined ? { force: values.force } : {}),
    },
  };
}

function main(): number {
  const parsed = parseRecordCli();
  if (parsed === undefined) return 2;
  const { path, snapshot } = recordReleaseSnapshot(parsed.root, parsed.options);
  console.log(
    `hub-compat: stored ${snapshot.kind} ${snapshot.id} (${snapshot.releasedAt}, ${snapshot.commit.slice(0, 10)}) — ${Object.keys(snapshot.routes).length} routes, ${Object.keys(snapshot.definitions).length} defs -> ${path}`,
  );
  return 0;
}

if (import.meta.main) cli(main);
