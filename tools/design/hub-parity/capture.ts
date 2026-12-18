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
/** How long one installed command may run before the capture gives up on it. */
const COMMAND_TIMEOUT_MS = 30_000;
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

/**
 * Runs the installed `jig` as dispatch launches it, with an empty home, only
 * PATH inherited, no standard input, no package installs and the fixed clock.
 * Each run that fails is noted in `failures`.
 */
function installedRunner(
  plugin: string,
  home: string,
  work: string,
  failures: string[],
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
        "--no-install",
        "--no-env-file",
        `--config=${join(plugin, "dispatch", "bunfig.toml")}`,
        "--preload",
        FIXED_CLOCK,
        join(plugin, "jig.ts"),
        ...args,
      ],
      {
        cwd: work,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: COMMAND_TIMEOUT_MS,
      },
    );
    const exit = result.exitCode ?? -1;
    const stderr = result.stderr.toString();
    if (exit !== 0)
      failures.push(`jig ${args.join(" ")} exited ${exit}: ${stderr.trim()}`);
    return { exit, stdout: result.stdout.toString(), stderr };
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
    const failures: string[] = [];
    const workflows = observeWorkflows(
      plugin,
      installedRunner(plugin, home, work, failures),
      clean,
    );
    if (workflows === null)
      throw new ReleaseCaptureError(
        `${tag}: a command list would not print: ${clean(failures.at(-1) ?? "")}`,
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

/** The captured releases' index; null only when none is captured yet. A present but unreadable index stops the capture. */
function capturedIndex(parity: string): ReleaseIndex | null {
  const { index, problems } = loadReleases(parity);
  if (index !== null || problems[0] === `${INDEX_FILE} is missing`)
    return index;
  throw new ReleaseCaptureError(problems.join("\n"));
}

function writeRecord(parity: string, record: ReleaseRecord): void {
  const next = capturedIndex(parity) ?? { pinned: record.tag, releases: [] };
  if (!next.releases.includes(record.tag)) next.releases.push(record.tag);
  mkdirSync(join(parity, "releases"), { recursive: true });
  writeFileSync(recordPath(parity, record.tag), serialize(record));
  writeFileSync(
    join(parity, INDEX_FILE),
    serialize({
      $comment:
        "The pinned full release and each release captured after it, oldest first. tools/design/capture-hub-release.ts writes this file and releases/; do not edit them by hand.",
      ...next,
    }),
  );
}

/** The release tags the checkout's HEAD contains, in version order. */
function releaseTags(repo: string): string[] {
  return git(repo, [
    "tag",
    "--list",
    "v*",
    "--merged",
    "HEAD",
    "--sort=v:refname",
  ])
    .split("\n")
    .filter(Boolean);
}

/** Release tags the checkout's HEAD contains, after the last captured one, in version order. */
export function interveningTags(repo: string, captured: string[]): string[] {
  const tags = releaseTags(repo);
  const last = captured.at(-1);
  if (last === undefined)
    throw new ReleaseCaptureError(
      "no release is pinned yet: capture one with --release",
    );
  const at = tags.indexOf(last);
  if (at < 0)
    throw new ReleaseCaptureError(`${last} is not a release HEAD contains`);
  return tags.slice(at + 1);
}

/** A tag may be captured when HEAD contains it and it is already captured, the first, or the release right after the last captured one. */
function refusedTag(repo: string, parity: string, tag: string): string | null {
  const tags = releaseTags(repo);
  const captured = capturedIndex(parity)?.releases ?? [];
  const last = captured.at(-1);
  if (!tags.includes(tag)) return `${tag} is not a release tag HEAD contains`;
  if (captured.includes(tag)) return null;
  if (last === undefined) return null;
  const next = tags[tags.indexOf(last) + 1];
  return tag === next
    ? null
    : `${tag} is not the release after ${last}, the last captured one; capture ${next ?? "no later release"} first, or every one with --intervening`;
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
    const refused = refusedTag(repo, parity, tag);
    if (refused !== null) throw new ReleaseCaptureError(refused);
    const record = captureRelease(repo, tag);
    writeRecord(parity, record);
    return record;
  });
}

/** The release tags after the last captured release; refused when none is captured or the index is unreadable. */
export function uncapturedTags(repo: string, parity: string): string[] {
  return interveningTags(repo, capturedIndex(parity)?.releases ?? []);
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
