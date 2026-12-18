// Changed-file ratchet: measure only the local per-file counters (`file-lines`
// and `grep`) on files changed between the merge base and the working tree.
//
// Because each local counter depends only on a file's path and its own text,
// every unchanged file contributes the same count to both sides and cancels
// out for both total-sum and per-file comparisons. Reading base blobs directly
// from git avoids checking out a second worktree, keeping local dispatched
// checks to tens of milliseconds while rejecting every growth the full ratchet
// would reject. The non-local counters (`biome-json`, `tsc` and `json`),
// `configs[]` and `support[]` loosenings, promotion hints and the empty-scope
// configuration error stay with the full ratchet, which CI runs.
import { posix } from "node:path";
import {
  cleanEnv,
  grepCountsWithCache,
  readCachedText,
  type TextCache,
} from "./ratchet-fast.ts";
import { fileLineCounts } from "./ratchet-file-lines.ts";
import type { Counter, Counts, RatchetConfig } from "./ratchet-types.ts";

export type LocalCounter = Extract<Counter, { format: "file-lines" | "grep" }>;

export interface ChangedLoosening {
  name: string;
  line: string;
}

class ChangedRatchetError extends Error {}

export interface RatchetOptions {
  configPath: string;
  baseRef: string;
  report: boolean;
  changedOnly: boolean;
}

export function parseRatchetOptions(args: string[]): RatchetOptions {
  const out: RatchetOptions = {
    configPath: "",
    baseRef: process.env.RATCHET_BASE || "origin/main",
    report: false,
    changedOnly: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--config") out.configPath = args[++i] ?? "";
    else if (a === "--base") out.baseRef = args[++i] ?? "";
    else if (a === "--report") out.report = true;
    else if (a === "--changed-only") out.changedOnly = true;
    else throw new ChangedRatchetError(`unknown argument: ${a}`);
  }
  if (!out.configPath)
    throw new ChangedRatchetError(
      "usage: ratchet.ts --config <file> [--base <ref>] [--report | --changed-only]",
    );
  if (out.report && out.changedOnly)
    throw new ChangedRatchetError(
      "choose --report or --changed-only, not both",
    );
  return out;
}

export interface ChangedRatchetOps {
  baseOf: (root: string, baseRef: string) => string | undefined;
  missingBase: (baseRef: string) => number;
  baseWiringOf: (
    commit: string,
    configPath: string,
  ) => RatchetConfig | undefined;
  counterChanged: (before: Counter, now: Counter) => boolean;
  compare: (
    base: Map<string, Counts>,
    head: Map<string, Counts>,
    wholeCounter?: ReadonlySet<string>,
    perFile?: ReadonlySet<string>,
    noPromotion?: ReadonlySet<string>,
  ) => { grew: string[]; promote: string[] };
  trailers: (values: string) => Set<string>;
  git: (args: string[], cwd: string) => string | undefined;
  report: (lines: {
    promote: string[];
    waived: ChangedLoosening[];
    grew: string[];
    loose: ChangedLoosening[];
  }) => void;
}

function gitNull(root: string, args: string[]): string[] {
  const r = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: cleanEnv(),
    stderr: "pipe",
  });
  if (r.exitCode !== 0)
    throw new ChangedRatchetError(
      `git ${args.join(" ")}: ${r.stderr.toString().trim()}`,
    );
  return r.stdout.toString().split("\0").filter(Boolean);
}

/** Files differing between `mergeBase` and the working tree or index, plus untracked non-ignored files. */
export function changedFilesSince(root: string, mergeBase: string): string[] {
  return [
    ...new Set([
      ...gitNull(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        mergeBase,
        "--",
      ]),
      ...gitNull(root, [
        "diff",
        "--cached",
        "--name-only",
        "--no-renames",
        "-z",
        mergeBase,
        "--",
      ]),
      ...gitNull(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ]),
  ];
}

function matchesLocalCounter(counter: LocalCounter, file: string): boolean {
  if (!file) return false;
  if (counter.format === "file-lines") {
    const include = new RegExp(counter.files);
    if (!include.test(file)) return false;
    return (
      counter.exclude === undefined || !new RegExp(counter.exclude).test(file)
    );
  }
  if (file.includes("/fixtures/") || file.startsWith("node_modules/"))
    return false;
  return counter.files === undefined || new RegExp(counter.files).test(file);
}

interface TreeEntry {
  mode: string;
  oid: string;
}

/** Regular and symlink blobs in `mergeBase`, keyed by repository-relative path. */
function baseBlobs(root: string, mergeBase: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (const record of gitNull(root, ["ls-tree", "-r", "-z", mergeBase])) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const [mode, type, oid] = meta;
    if (type !== "blob" || !mode || !oid) continue;
    entries.set(record.slice(tab + 1), { mode, oid });
  }
  return entries;
}

/** Read a batch of git blobs by object id using byte-exact offsets for UTF-8 safety. */
function batchReadBlobs(
  root: string,
  oids: readonly string[],
): Map<string, string | undefined> {
  const unique = [...new Set(oids)];
  const out = new Map<string, string | undefined>();
  if (unique.length === 0) return out;
  const input = `${unique.join("\n")}\n`;
  const r = Bun.spawnSync(["git", "cat-file", "--batch"], {
    cwd: root,
    env: cleanEnv(),
    stdin: Buffer.from(input, "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0)
    throw new ChangedRatchetError(
      `git cat-file --batch: ${r.stderr.toString().trim()}`,
    );
  const buf = r.stdout;
  let pos = 0;
  for (const oid of unique) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0)
      throw new ChangedRatchetError(
        `git cat-file --batch: truncated header for ${oid}`,
      );
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    const parts = header.split(" ");
    if (parts[1] === "missing") {
      out.set(oid, undefined);
      continue;
    }
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || pos + size > buf.length)
      throw new ChangedRatchetError(
        `git cat-file --batch: invalid size in ${header}`,
      );
    out.set(oid, buf.subarray(pos, pos + size).toString("utf8"));
    pos += size + 1;
  }
  return out;
}

function resolveSymlinkOid(
  root: string,
  path: string,
  blobs: Map<string, TreeEntry>,
): string | undefined {
  let current = path;
  for (let depth = 0; depth < 8; depth++) {
    const entry = blobs.get(current);
    if (!entry) return undefined;
    if (entry.mode !== "120000") return entry.oid;
    const target = batchReadBlobs(root, [entry.oid]).get(entry.oid);
    if (target === undefined) return undefined;
    const resolved = posix.normalize(
      posix.join(posix.dirname(current), target),
    );
    if (resolved.startsWith("../") || resolved === "..") return undefined;
    current = resolved;
  }
  return undefined;
}

/** Read `paths` as they stood in `mergeBase` without checking out a worktree. */
export function readBaseFiles(
  root: string,
  mergeBase: string,
  paths: readonly string[],
): TextCache {
  const cache: TextCache = new Map();
  if (paths.length === 0) return cache;
  const blobs = baseBlobs(root, mergeBase);
  const pathOids = new Map<string, string>();
  for (const path of paths) {
    const entry = blobs.get(path);
    if (!entry) {
      cache.set(path, undefined);
      continue;
    }
    const oid =
      entry.mode === "120000"
        ? resolveSymlinkOid(root, path, blobs)
        : entry.oid;
    if (oid === undefined) cache.set(path, undefined);
    else pathOids.set(path, oid);
  }
  const byOid = batchReadBlobs(root, [...pathOids.values()]);
  for (const [path, oid] of pathOids) cache.set(path, byOid.get(oid));
  return cache;
}

function measureLocal(
  root: string,
  files: string[],
  counters: LocalCounter[],
  cache: TextCache,
  read: (file: string) => string | undefined,
): Map<string, Counts> {
  const out = new Map<string, Counts>();
  for (const c of counters) {
    if (c.format === "file-lines") {
      // A changed-file slice may touch no file in a counter's scope (e.g. no
      // SKILL.md changed), so it is measured as a historical tree: the
      // empty-scope configuration error belongs to the full ratchet, and a
      // mistyped files expression passes this mode.
      out.set(c.name, fileLineCounts(root, files, c, true, read));
    } else {
      out.set(
        c.name,
        grepCountsWithCache(root, files, c.patterns, c.files, cache),
      );
    }
  }
  return out;
}

function localWiringLoosenings(
  baseWiring: RatchetConfig | undefined,
  config: RatchetConfig,
  counterChanged: (before: Counter, now: Counter) => boolean,
): ChangedLoosening[] {
  if (!baseWiring) return [];
  return baseWiring.counters
    .filter(
      (before) =>
        (before.format === "file-lines" || before.format === "grep") &&
        (() => {
          const now = config.counters.find((c) => c.name === before.name);
          return !now || counterChanged(before, now);
        })(),
    )
    .map((before) => ({
      name: before.name,
      line: `ratchet wiring: counter ${before.name}`,
    }));
}

/** Run only local per-file counters (`file-lines` and `grep`) on changed files. */
export function runChangedOnly(
  root: string,
  configPath: string,
  config: RatchetConfig,
  baseRef: string,
  ops: ChangedRatchetOps,
): number {
  const localCounters = config.counters.filter(
    (c): c is LocalCounter => c.format === "file-lines" || c.format === "grep",
  );
  const mergeBase = ops.baseOf(root, baseRef);
  if (!mergeBase) return ops.missingBase(baseRef);

  const values =
    ops.git(
      [
        "log",
        "--format=%(trailers:key=Ratchet-Loosen,valueonly,separator=%x0A)",
        `${mergeBase}..HEAD`,
      ],
      root,
    ) ?? "";
  const allowed = ops.trailers(values);
  const baseWiring = ops.baseWiringOf(mergeBase, configPath);
  const allLoose = localWiringLoosenings(
    baseWiring,
    config,
    ops.counterChanged,
  );
  const waived = allLoose.filter((l) => allowed.has(l.name));
  const loose = allLoose.filter((l) => !allowed.has(l.name));

  const changed = changedFilesSince(root, mergeBase);
  const relevant = changed.filter((file) =>
    localCounters.some((c) => matchesLocalCounter(c, file)),
  );
  let grew: string[] = [];
  if (relevant.length > 0 && localCounters.length > 0) {
    const relevantSet = new Set(relevant);
    const headFiles = gitNull(root, [
      "ls-files",
      "-co",
      "--exclude-standard",
      "-z",
    ]).filter((file) => relevantSet.has(file));
    const baseCache = readBaseFiles(root, mergeBase, relevant);
    const baseFiles = relevant.filter(
      (file) => baseCache.get(file) !== undefined,
    );
    const headCache: TextCache = new Map();
    const baseCounts = measureLocal(
      root,
      baseFiles,
      localCounters,
      baseCache,
      (file) => baseCache.get(file),
    );
    const headCounts = measureLocal(
      root,
      headFiles,
      localCounters,
      headCache,
      (file) => readCachedText(root, file, headCache),
    );
    const perFile = new Set(
      localCounters
        .filter((c) => c.format === "file-lines" && c.per === "file")
        .map((c) => c.name),
    );
    // Promotion is a whole-repository signal: a changed-file slice cannot prove
    // every unchanged file is at zero.
    const noPromotion = new Set(localCounters.map((c) => c.name));
    grew = ops.compare(
      baseCounts,
      headCounts,
      new Set(),
      perFile,
      noPromotion,
    ).grew;
  }

  ops.report({ promote: [], waived, grew, loose });
  if (grew.length || loose.length) return 1;
  console.log(
    `ratchet (changed-only): no count grew and no rule loosened without a Ratchet-Loosen trailer against ${mergeBase.slice(0, 12)} (${changed.length} changed file(s), ${localCounters.length} counters: ${localCounters.map((c) => c.name).join(", ")})`,
  );
  return 0;
}
