/**
 * Capture a full plugin release for the hosted hub's workflow parity
 * (design/hub-parity/README.md § The release baseline): install the release
 * tag's plugin outside the checkout, digest its bytes, observe every
 * workflow it installs under a fixed clock and record the sanitized result.
 * tools/design/capture-hub-release.ts is its command line.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  INDEX_FILE,
  loadReleases,
  type ReleaseIndex,
  type ReleaseRecord,
  readInventory,
  recordPath,
  releaseProblems,
} from "./baseline.ts";
import {
  type JigRunner,
  observeWorkflows,
  sanitizer,
  treeDigest,
} from "./release.ts";

const CLOCK = "2026-01-01T00:00:00.000Z";
const FIXED_CLOCK = join(import.meta.dir, "fixed-clock.ts");
/** A capture that cannot proceed: a missing tag, a failed install or a usage error. */
export class ReleaseCaptureError extends Error {
  readonly code = "release-capture";
}

function git(repo: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    throw new ReleaseCaptureError(
      `git ${args.join(" ")}: ${result.stderr.toString()}`,
    );
  return result.stdout.toString().trim();
}

/** Extract the tag's plugin directory into a fresh directory outside the checkout. */
function install(repo: string, tag: string): { root: string; commit: string } {
  const commit = git(repo, ["rev-parse", "--verify", `${tag}^{commit}`]);
  const root = mkdtempSync(join(tmpdir(), "jig-hub-release-"));
  if (!relative(repo, root).startsWith(".."))
    throw new ReleaseCaptureError(
      `the install directory ${root} is inside the checkout`,
    );
  const archive = Bun.spawnSync(
    ["git", "archive", "--format=tar", commit, "plugin"],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  if (archive.exitCode !== 0)
    throw new ReleaseCaptureError(
      `git archive ${tag}: ${archive.stderr.toString()}`,
    );
  const untar = Bun.spawnSync(["tar", "-x", "-C", root], {
    stdin: archive.stdout,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (untar.exitCode !== 0)
    throw new ReleaseCaptureError(`tar: ${untar.stderr.toString()}`);
  return { root, commit };
}

/** Runs the installed `jig` as dispatch launches it, with an empty home, no inherited settings and the fixed clock. */
function installedRunner(
  plugin: string,
  home: string,
  work: string,
): JigRunner {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    TMPDIR: work,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    HUB_PARITY_CLOCK: CLOCK,
  };
  return (args) => {
    const result = Bun.spawnSync(
      [
        "bun",
        "--no-env-file",
        `--config=${join(plugin, "dispatch", "bunfig.toml")}`,
        "--preload",
        FIXED_CLOCK,
        join(plugin, "jig.ts"),
        ...args,
      ],
      { cwd: work, env, stdout: "pipe", stderr: "pipe" },
    );
    return {
      exit: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
}

/** Install and observe one release; the install leaves nothing behind. */
export function captureRelease(repo: string, tag: string): ReleaseRecord {
  const { root, commit } = install(repo, tag);
  const home = mkdtempSync(join(tmpdir(), "jig-hub-release-home-"));
  const work = mkdtempSync(join(tmpdir(), "jig-hub-release-work-"));
  try {
    const plugin = join(root, "plugin");
    const clean = sanitizer([
      [plugin, "<plugin>"],
      [root, "<install>"],
      [home, "<home>"],
      [work, "<work>"],
      [repo, "<checkout>"],
      [tmpdir(), "<tmp>"],
    ]);
    const workflows = observeWorkflows(
      plugin,
      installedRunner(plugin, home, work),
      clean,
    );
    if (workflows === null)
      throw new ReleaseCaptureError(
        `${tag}: the installed jig --help would not print`,
      );
    return {
      tag,
      commit,
      source: `git archive ${commit} plugin`,
      ...treeDigest(plugin),
      clock: CLOCK,
      workflows,
    };
  } finally {
    for (const dir of [root, home, work])
      rmSync(dir, { recursive: true, force: true });
  }
}

const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function writeRecord(parity: string, record: ReleaseRecord): void {
  mkdirSync(join(parity, "releases"), { recursive: true });
  writeFileSync(recordPath(parity, record.tag), serialize(record));
  const { index } = loadReleases(parity);
  const next: ReleaseIndex = index ?? { pinned: record.tag, releases: [] };
  if (!next.releases.includes(record.tag)) next.releases.push(record.tag);
  writeFileSync(
    join(parity, INDEX_FILE),
    serialize({
      $comment:
        "The pinned full release and each release captured after it, oldest first. tools/design/capture-hub-release.ts writes this file and releases/; do not edit them by hand.",
      ...next,
    }),
  );
}

/** Release tags the checkout's HEAD contains, after the last captured one, in version order. */
export function interveningTags(repo: string, captured: string[]): string[] {
  const tags = git(repo, [
    "tag",
    "--list",
    "v*",
    "--merged",
    "HEAD",
    "--sort=v:refname",
  ])
    .split("\n")
    .filter(Boolean);
  const last = captured.at(-1);
  if (last === undefined)
    throw new ReleaseCaptureError("no release is pinned yet");
  const at = tags.indexOf(last);
  if (at < 0)
    throw new ReleaseCaptureError(`${last} is not a release HEAD contains`);
  return tags.slice(at + 1);
}

/** Field-level differences between two captures of the same release. */
export function differences(was: ReleaseRecord, now: ReleaseRecord): string[] {
  const found: string[] = [];
  for (const key of ["commit", "digest", "files", "clock"] as const)
    if (was[key] !== now[key]) found.push(`${was.tag}: its ${key} changed`);
  const before = new Map(was.workflows.map((w) => [w.id, serialize(w)]));
  const after = new Map(now.workflows.map((w) => [w.id, serialize(w)]));
  for (const id of new Set([...before.keys(), ...after.keys()]))
    if (before.get(id) !== after.get(id))
      found.push(`${was.tag}: ${id} is observed differently`);
  return found;
}

/** Capture each tag in turn and record it; the first ever captured becomes the pinned release. */
export function captureTags(
  repo: string,
  parity: string,
  tags: string[],
): ReleaseRecord[] {
  return tags.map((tag) => {
    const record = captureRelease(repo, tag);
    writeRecord(parity, record);
    return record;
  });
}

/** The tags after the last captured release, or every one when none is captured. */
export function uncapturedTags(repo: string, parity: string): string[] {
  return interveningTags(repo, loadReleases(parity).index?.releases ?? []);
}

/**
 * Reinstall every captured release and report each change, each release
 * published after the last captured one, and each disagreement with the
 * inventory; empty when the baseline still holds.
 */
export function checkReleases(repo: string, parity: string): string[] {
  const { records, problems } = loadReleases(parity);
  return [
    ...problems,
    ...records.flatMap((r) => differences(r, captureRelease(repo, r.tag))),
    ...uncapturedTags(repo, parity).map(
      (tag) =>
        `${tag}: a release after the last captured one is not captured, which blocks parity acceptance; run --intervening`,
    ),
    ...releaseProblems(parity, readInventory(parity)),
  ];
}
