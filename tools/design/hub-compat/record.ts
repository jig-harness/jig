#!/usr/bin/env bun
// Scope: stores a release's (or baseline's) hub-machine wire contract copy
// under `packages/protocol/compatibility/releases/`. Reads directly from the
// requested checkout or from a git commit in a temporary worktree — never from
// a running hub.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import {
  type ContractSnapshot,
  HubCompatError,
  type SnapshotKind,
} from "./types.ts";
import { parsePlainDate } from "./window.ts";
import {
  assertSafeGitRev,
  CHECKOUT_ROOT,
  extractSnapshotFromGitCommit,
  extractSnapshotFromWorktree,
  GIT,
  gitOutput,
  sameCheckoutRoot,
} from "./worktree-extract.ts";

const USAGE =
  "usage: bun tools/design/hub-compat/record.ts --id <release-id> [--date <YYYY-MM-DD>] [--kind release|baseline] [--commit <rev>] [--out-dir <dir>] [--force]";

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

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
  const manifest = Bun.resolveSync(
    "@biomejs/biome/package.json",
    CHECKOUT_ROOT,
  );
  const bin = join(dirname(manifest), "bin", "biome");
  const run = spawnSync(
    process.execPath,
    [bin, "format", "--write", filePath],
    { cwd: CHECKOUT_ROOT, encoding: "utf8", timeout: 30_000 },
  );
  if (run.error !== undefined || run.status !== 0) {
    throw new HubCompatError(
      `biome format failed on ${filePath}: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
    );
  }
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

export function recordReleaseSnapshot(
  root: string,
  options: RecordOptions,
): { path: string; snapshot: ContractSnapshot } {
  const resolvedRoot = resolve(root);
  const id = options.id;
  if (!ID_RE.test(id)) {
    throw new HubCompatError(
      `invalid release id "${id}": must match ${ID_RE.source}`,
    );
  }
  const kind: SnapshotKind = options.kind ?? "release";
  if (options.commit === undefined) assertCleanWorkingTree(resolvedRoot);
  const rev = options.commit ?? "HEAD";
  const info = commitUtcDate(resolvedRoot, rev);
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
    join(resolvedRoot, "packages", "protocol", "compatibility", "releases");
  const fileName = kind === "baseline" ? `baseline-${id}.json` : `${id}.json`;
  const outPath = join(outDir, fileName);
  if (existsSync(outPath) && !options.force) {
    throw new HubCompatError(
      `snapshot already exists at ${outPath}; pass --force to overwrite`,
    );
  }

  const meta = { id, kind, commit: info.sha, releasedAt };
  const snapshot = options.commit
    ? extractSnapshotFromGitCommit(resolvedRoot, info.sha, meta)
    : sameCheckoutRoot(resolvedRoot, CHECKOUT_ROOT)
      ? extractCurrentSnapshot(meta, resolvedRoot)
      : extractSnapshotFromWorktree(
          CHECKOUT_ROOT,
          resolvedRoot,
          `root ${resolvedRoot}`,
          meta,
        );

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
    root: resolve(values.root ?? CHECKOUT_ROOT),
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
