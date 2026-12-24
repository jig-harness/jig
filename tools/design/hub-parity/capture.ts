/**
 * Capture a full plugin release for the hosted hub's workflow parity
 * (design/hub-parity/README.md § The release baseline): install the release
 * tag's shipped artifact outside the checkout, digest its bytes, observe
 * every workflow it installs inside the host's verified confinement under
 * a fixed clock and record the sanitized result.
 * tools/design/capture-hub-release.ts is its command line.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  isShipped,
  MARKETPLACE_FILES,
  shippedEntries,
} from "../../plugin/artifact.ts";
import type { CheckRunner, StagedFile } from "../../procedures/contract.ts";
import { examineHost } from "../../procedures/examination.ts";
import { DEFAULT_LIMITS, SCRATCH } from "../../procedures/sandbox.ts";
import {
  INDEX_FILE,
  loadReleases,
  readReleaseRecord,
  type ReleaseIndex,
  type ReleaseRecord,
  readInventory,
  recordPath,
  releaseProblems,
} from "./baseline.ts";
import {
  type BatchJigRunner,
  byCodeUnit,
  type CommandResult,
  filesIn,
  observeInstalledWorkflows,
  sanitizer,
  sha256,
  treeDigest,
} from "./release.ts";
import type { SandboxRequest, SandboxResult } from "./observe-sandbox.ts";

const CLOCK = "2026-01-01T00:00:00.000Z";
/** How long one installed command may run before the capture gives up on it. */
const COMMAND_TIMEOUT_MS = 30_000;
/** How long one confined batch of observations may take. */
const BATCH_TIMEOUT_MS = 240_000;
const FIXED_CLOCK = join(import.meta.dir, "fixed-clock.ts");
const OBSERVE_PROGRAM = join(import.meta.dir, "observe-sandbox.ts");
/** The bounds of a capture's confinement: enough output for every observed help and refusal. */
const CAPTURE_LIMITS = {
  ...DEFAULT_LIMITS,
  outputBytes: 8 * 1024 * 1024,
  diagnosticBytes: 1024 * 1024,
};
const ARCHIVE_EXCLUDES = [
  "plugin/**/__tests__/**",
  "plugin/**/__tests__",
  "plugin/**/AGENTS.md",
  "plugin/**/CLAUDE.md",
].map((pattern) => `:(glob,exclude)${pattern}`);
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

/** The tag's release artifact, without the files the release filter leaves out. */
function install(repo: string, tag: string): { root: string; commit: string } {
  const commit = git(repo, ["rev-parse", "--verify", `${tag}^{commit}`]);
  const root = mkdtempSync(join(tmpdir(), "jig-hub-release-"));
  const rel = relative(repo, root);
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    rmSync(root, { recursive: true, force: true });
    throw new ReleaseCaptureError(
      `the install directory ${root} is inside the checkout`,
    );
  }
  let expected: string[];
  try {
    expected = shippedEntries(repo, commit)
      .map((entry) => entry.path)
      .sort(byCodeUnit);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw new ReleaseCaptureError(
      error instanceof Error ? error.message : String(error),
    );
  }
  const archive = Bun.spawnSync(
    [
      "git",
      "archive",
      "--format=tar",
      commit,
      "--",
      "plugin",
      ...ARCHIVE_EXCLUDES,
      ...MARKETPLACE_FILES,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  if (archive.exitCode !== 0) {
    rmSync(root, { recursive: true, force: true });
    throw new ReleaseCaptureError(
      `git archive ${tag}: ${archive.stderr.toString()}`,
    );
  }
  const untar = Bun.spawnSync(["tar", "-x", "-C", root], {
    stdin: archive.stdout,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (untar.exitCode !== 0) {
    rmSync(root, { recursive: true, force: true });
    throw new ReleaseCaptureError(`tar: ${untar.stderr.toString()}`);
  }
  for (const path of filesIn(root))
    if (!isShipped(path)) rmSync(join(root, path), { force: true });
  const actual = filesIn(root);
  if (actual.join("\n") !== expected.join("\n")) {
    rmSync(root, { recursive: true, force: true });
    throw new ReleaseCaptureError(
      `${tag}: the installed artifact does not match the release filter`,
    );
  }
  return { root, commit };
}

/** One confinement for every capture in this process, examining this host once. */
let captureRunnerPromise:
  | Promise<Awaited<ReturnType<typeof examineHost>>>
  | undefined;
function captureRunner() {
  captureRunnerPromise ??= examineHost({ limits: CAPTURE_LIMITS });
  return captureRunnerPromise;
}

function stagedFile(path: string, bytes: Uint8Array): StagedFile {
  return { path, bytes, sha256: sha256(bytes) };
}

function isCommandResult(value: unknown): value is CommandResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as CommandResult).exit === "number" &&
    typeof (value as CommandResult).stdout === "string" &&
    typeof (value as CommandResult).stderr === "string"
  );
}

/** A batch runner that stages the artifact once and runs each batch in one confined process. */
function confinedBatchRunner(
  run: CheckRunner,
  program: [StagedFile, ...StagedFile[]],
): BatchJigRunner {
  return async (commands) => {
    const request: SandboxRequest = {
      plugin: "/procedure/plugin",
      bunfig: "/procedure/plugin/gc/bunfig.toml",
      preload: "/procedure/fixed-clock.ts",
      clock: CLOCK,
      timeoutMs: COMMAND_TIMEOUT_MS,
      scratch: SCRATCH,
      cwd: `${SCRATCH}/work`,
      home: `${SCRATCH}/home`,
      commands,
    };
    const outcome = await run.run({
      program,
      inputs: [],
      request: JSON.stringify(request),
      timeoutMs: BATCH_TIMEOUT_MS,
    });
    if (!outcome.ok)
      throw new ReleaseCaptureError(
        `the release's commands could not be confined: ${outcome.failure.reason}`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(outcome.value.stdout);
    } catch (error) {
      throw new ReleaseCaptureError(
        `the confined observations did not print JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!Array.isArray(parsed) || !parsed.every(isCommandResult))
      throw new ReleaseCaptureError(
        "the confined observations are not a list of command results",
      );
    return parsed as SandboxResult[];
  };
}

/** Install and observe one release in the confinement; the install leaves nothing behind. */
export async function captureRelease(
  repo: string,
  tag: string,
): Promise<ReleaseRecord> {
  const { root, commit } = install(repo, tag);
  try {
    const plugin = join(root, "plugin");
    const clean = sanitizer([
      ["/procedure/plugin", "<plugin>"],
      ["/procedure", "<install>"],
      ["/scratch/home", "<home>"],
      ["/scratch/work", "<work>"],
      ["/scratch", "<tmp>"],
      ["/tmp", "<tmp>"],
      [repo, "<checkout>"],
    ]);
    const examination = await captureRunner();
    if (!examination.runner.ok)
      throw new ReleaseCaptureError(
        `the release's commands could not be confined: ${examination.runner.failure.reason}`,
      );
    const artifacts = filesIn(root).map((path) =>
      stagedFile(path, readFileSync(join(root, path))),
    );
    const program: [StagedFile, ...StagedFile[]] = [
      stagedFile("observe.ts", readFileSync(OBSERVE_PROGRAM)),
      stagedFile("fixed-clock.ts", readFileSync(FIXED_CLOCK)),
      ...artifacts,
    ];
    const runBatch = confinedBatchRunner(examination.runner.value, program);
    const workflows = await observeInstalledWorkflows(plugin, runBatch, clean);
    if (workflows === null)
      throw new ReleaseCaptureError(`${tag}: a command list would not print`);
    return {
      tag,
      commit,
      source: `release artifact ${commit}`,
      ...treeDigest(root),
      clock: CLOCK,
      workflows,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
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
  const existing = readReleaseRecord(parity, record.tag);
  if (next.releases.includes(record.tag) && existing === null)
    throw new ReleaseCaptureError(
      `${record.tag}: ${INDEX_FILE} lists it but its release record is missing`,
    );
  if (existing !== null) {
    const changed = differences(existing, record);
    if (changed.length > 0)
      throw new ReleaseCaptureError(
        [
          `${record.tag} is already captured; refusing to replace it:`,
          ...changed,
        ].join("\n"),
      );
    if (next.releases.includes(record.tag)) return;
  }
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
export async function captureTags(
  repo: string,
  parity: string,
  tags: string[],
): Promise<ReleaseRecord[]> {
  const records: ReleaseRecord[] = [];
  for (const tag of tags) {
    const refused = refusedTag(repo, parity, tag);
    if (refused !== null) throw new ReleaseCaptureError(refused);
    const record = await captureRelease(repo, tag);
    writeRecord(parity, record);
    records.push(record);
  }
  return records;
}

/** The release tags after the last captured release; refused when none is captured or the index is unreadable. */
export function uncapturedTags(repo: string, parity: string): string[] {
  return interveningTags(repo, capturedIndex(parity)?.releases ?? []);
}

export interface RemoteReleaseTag {
  name: string;
  commit: string;
}

/** The release tags the release source publishes, in version order; fail closed when they cannot be read. */
function remoteReleaseTags(
  repo: string,
): { tags: RemoteReleaseTag[] } | { problem: string } {
  const remotes = git(repo, ["remote"]).split("\n").filter(Boolean);
  const remote = remotes.includes("origin")
    ? "origin"
    : remotes.length === 1
      ? (remotes[0] ?? null)
      : null;
  if (remote === null)
    return {
      problem:
        "the release source is unknown: an origin remote or one remote is required",
    };
  const result = Bun.spawnSync(
    ["git", "ls-remote", "--tags", "--sort=v:refname", remote, "refs/tags/v*"],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0)
    return {
      problem: `the release source ${remote} could not be read: ${result.stderr.toString().trim()}`,
    };
  const byName = new Map<string, { id: string; peeled?: string }>();
  for (const line of result.stdout.toString().split("\n")) {
    const [id, ref] = line.split("\t");
    if (!id || !ref) continue;
    const peeled = ref.endsWith("^{}");
    const name = ref.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
    if (name === "") continue;
    const entry = byName.get(name) ?? { id };
    if (peeled) entry.peeled = id;
    byName.set(name, entry);
  }
  const tags = [...byName].map(([name, { id, peeled }]) => ({
    name,
    commit: peeled ?? id,
  }));
  return { tags };
}

/** Each captured release whose published tag no longer points at its captured commit. */
export function movedTagProblems(
  remote: readonly RemoteReleaseTag[],
  records: readonly Pick<ReleaseRecord, "tag" | "commit">[],
): string[] {
  return records.flatMap((record) => {
    const published = remote.find((tag) => tag.name === record.tag)?.commit;
    return published !== undefined && published !== record.commit
      ? [
          `${record.tag}: the release source's tag moved from the captured commit ${record.commit} to ${published}`,
        ]
      : [];
  });
}

/** The indexed releases must be a contiguous prefix of the release source's tags from the pinned one. */
function sequenceProblems(index: ReleaseIndex, tags: string[]): string[] {
  const pinnedAt = tags.indexOf(index.pinned);
  if (pinnedAt < 0)
    return [
      `${index.pinned}: the pinned release is not a release tag of the release source`,
    ];
  const found: string[] = [];
  for (const [at, actual] of index.releases.entries()) {
    const expected = tags[pinnedAt + at];
    if (expected === undefined) {
      found.push(
        `${actual}: is not a release after ${index.pinned} in the release source`,
      );
      return found;
    }
    if (actual === expected) continue;
    const actualAt = tags.indexOf(actual);
    if (actualAt > pinnedAt + at)
      found.push(
        `${expected}: a release before ${actual} is not captured, which blocks parity acceptance`,
      );
    else
      found.push(
        `${actual}: is not the release after ${at === 0 ? index.pinned : (tags[pinnedAt + at - 1] ?? index.pinned)} (${expected}) in the release source`,
      );
    return found;
  }
  return found;
}

/**
 * Reinstall every captured release and report each change, each release
 * published after the last captured one, and each disagreement with the
 * inventory; empty when the baseline still holds.
 */
export async function checkReleases(
  repo: string,
  parity: string,
): Promise<string[]> {
  const { index, records, problems } = loadReleases(parity);
  const found = [...problems];
  const remote = remoteReleaseTags(repo);
  if ("problem" in remote) found.push(remote.problem);
  else {
    const names = remote.tags.map((tag) => tag.name);
    if (index !== null) {
      found.push(...sequenceProblems(index, names));
      const last = index.releases.at(-1);
      if (last !== undefined) {
        const at = names.indexOf(last);
        const after = at < 0 ? [] : names.slice(at + 1);
        found.push(
          ...after.map(
            (tag) =>
              `${tag}: a release after the last captured one is not captured, which blocks parity acceptance; run --intervening`,
          ),
        );
      }
    }
    found.push(...movedTagProblems(remote.tags, records));
  }
  for (const record of records) {
    const current = await captureRelease(repo, record.tag);
    found.push(...differences(record, current));
  }
  found.push(...releaseProblems(parity, readInventory(parity)));
  return found;
}
