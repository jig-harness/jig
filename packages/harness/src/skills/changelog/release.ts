// The release step: after a merge, write every change note into the
// changelog, move the version when a note asks for a release, and delete the
// notes. It runs on the integration branch, one run at a time, so no two
// pull requests ever pick the same version or edit the same lines. It writes
// files only; committing, tagging and pushing are the caller's.
//
// Every note waiting is one release: when several merges landed before the
// step ran, they ship together, as the largest bump any of them asks for with
// all of their notes. The step releases the tree it runs on, so it cannot
// release an earlier merge on its own: that version would carry the later
// merges' code under an earlier merge's number and notes.
//
// A file that must name the version a change ships in (a "since" field, say)
// names a placeholder instead, which the step replaces with the version it
// releases: a branch cannot know that version before it merges.
//
// Where the repository keeps a consumer-actions record
// (`changelog.consumer_actions_record`), the step derives it again from the
// changelog it writes, so the record and the release land in one commit.
//
// Everything it needs is the repository's `changelog:` configuration
// (.config/jig.yaml); a repository without `changelog.file` gets nothing
// written.
//
// Usage: bun release.ts [--root <dir>] [--date YYYY-MM-DD] [--dry-run] [--json]
// Prints what it released (with --json, `{ plugin, configured, version,
// previous, notes, waiting, stamped, changelog, release }`, where `version` is
// null when no note asked for a release, `notes` are the notes written in,
// `waiting` those left for a release, `changelog` the changelog's path and
// `release` the configured `{ push, branch }` the release reaches the
// integration branch by; the last two are null when the skill is off).
// Exit: 0 written, or nothing to write; 1 a note is malformed or a step failed
// (version files that disagree, `after_version`, no origin for the links of a
// Common Changelog release); 2 a usage error, an invalid configuration or an
// unreadable file.
import { ChangelogError } from "../../../../../plugin/shared/changelog/errors.ts";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fail, runMain } from "../../../../../plugin/shared/cli.ts";
import { errnoCode } from "../../../../../plugin/shared/errors.ts";
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import { banner } from "../../shared/changelog/banner.ts";
import {
  type ChangeNote,
  nextVersion,
  rebaseLinks,
} from "../../../../../plugin/shared/changelog/change-notes.ts";
import { nextVersionWithFirst } from "../../../../../plugin/shared/changelog/products.ts";
import { isMultiResolved, runMultiRelease } from "./multi-release.ts";
import {
  AFTER_VERSION_IN_CI,
  AFTER_VERSION_TIMEOUT,
  isCalendarDay,
  MalformedNotes,
  type ReleaseEnv,
  type ReleaseOptions,
  releaseDateOf,
  requireAfterVersionAllowed,
  runAfterVersion,
} from "./release-shared.ts";
import {
  applyCommonChangelog,
  credited,
} from "../../shared/changelog/common-changelog.ts";
import {
  loadResolved,
  type Placeholder,
} from "../../../../../plugin/shared/changelog/config.ts";
import { recordUpdate } from "./consumer-actions-record.ts";
import { releasedVersions } from "../../../../../plugin/shared/changelog/formats.ts";
import { creditOf, originLinks } from "../../shared/changelog/history.ts";
import { applyKeepAChangelog } from "../../shared/changelog/keep-a-changelog.ts";
import {
  currentVersionOf,
  readNotes,
  tagsOf,
  tryGit,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import { withVersion } from "../../../../../plugin/shared/changelog/versions.ts";

type Env = ReleaseEnv;

export {
  AFTER_VERSION_IN_CI,
  AFTER_VERSION_TIMEOUT,
  isCalendarDay,
  MalformedNotes,
  type ReleaseOptions,
};

export interface ReleaseResult {
  /** The version released; null when no note asked for one. */
  version: string | null;
  previous: string;
  /** The notes written in, in the order they merged. */
  notes: string[];
  /** The notes left in the folder, waiting for a release. */
  waiting: string[];
  /** The files whose placeholder now names the version. */
  stamped: string[];
  /** The changelog as written (or as it would be, on a dry run). */
  changelog: string;
}

/** The notes waiting, read; throws, naming each, when one cannot be read. */
function waitingNotes(options: ReleaseOptions): ChangeNote[] {
  const { notes, errors } = readNotes(options);
  if (errors.length)
    throw new MalformedNotes(
      `change notes the release cannot read:\n  ${errors.join("\n  ")}`,
    );
  // Order needs the whole history, and so do the authors a format credits.
  if (notes.length > 1 || (notes.length && options.format.credits))
    requireHistory(options.root);
  return notes;
}

const releaseDate = releaseDateOf;

/** The changelog with `written` in, in the format of the repository. */
function changelogWith(
  options: ReleaseOptions,
  before: string,
  written: ChangeNote[],
  version: string | null,
  previous: string,
): string {
  const { format } = options;
  const links = format.credits ? originLinks(options.root) : null;
  const toChangelog = written.map((n) => {
    const moved = rebaseLinks(n, options.notes, dirname(options.changelog));
    return format.credits
      ? credited(moved, creditFor(options, n), links)
      : moved;
  });
  const settings = {
    version,
    date: releaseDate(options.date),
    tagPrefix: options.tagPrefix,
    unreleased: options.unreleased,
    links,
  };
  if (!format.credits)
    return applyKeepAChangelog(before, toChangelog, {
      ...settings,
      previous,
      firstRelease: isFirstRelease(options, before, previous),
    });
  requireOneNotice(written);
  return applyCommonChangelog(before, toChangelog, {
    ...settings,
    previous: releasedVersions(before, format)[0] ?? null,
  });
}

/** What a release writes, computed and checked before the first file is. */
interface Plan {
  result: ReleaseResult;
  /** Each file's path with the text the release gives it. */
  writes: Map<string, string>;
  /** The notes written in, which the release deletes. */
  written: ChangeNote[];
  /** The command to run once the files are written; null for none. */
  afterVersion: string | null;
}

/**
 * The notes a release writes in. A note without a release is written under
 * Unreleased at once, or waits for the release that carries it.
 */
const writtenNotes = (
  options: ReleaseOptions,
  notes: ChangeNote[],
): ChangeNote[] =>
  options.unreleased === "write" || notes.some((n) => n.release !== null)
    ? notes
    : [];

/** The release `options` asks for, computed; throws on a malformed note. */
function plan(options: ReleaseOptions, withAfterVersion: boolean): Plan {
  releaseDate(options.date);
  const notes = waitingNotes(options);
  const previous = currentVersionOf(options);
  const changelogPath = join(options.root, options.changelog);
  const before = readFileSync(changelogPath, "utf8");
  const written = writtenNotes(options, notes);
  const waiting = notes.filter((n) => !written.includes(n)).map((n) => n.file);
  if (!written.length)
    return {
      result: {
        version: null,
        previous,
        notes: [],
        waiting,
        stamped: [],
        changelog: before,
      },
      writes: new Map(),
      written: [],
      afterVersion: null,
    };
  const version = nextVersionWithFirst(
    previous,
    written.flatMap((n) => (n.release ? [n.release] : [])),
    options.config.firstVersion ?? null,
    nextVersion,
  );
  const afterVersion =
    version && withAfterVersion ? options.config.afterVersion : null;
  if (afterVersion && !options.dryRun) requireAfterVersionAllowed(options.env);
  const changelog = changelogWith(options, before, written, version, previous);
  const computed = new Map<string, string>([
    ...(version ? versionWrites(options, previous, version) : []),
    [changelogPath, changelog],
    ...recordWrite(options, changelog),
  ]);
  // A placeholder is filled in the text already computed for a file the
  // release writes itself, never in a fresh read that would overwrite it.
  const stamped = version
    ? stamp(options.root, options.config.placeholders, version, computed)
    : new Map<string, string>();
  return {
    result: {
      version,
      previous,
      notes: written.map((n) => n.file),
      waiting,
      stamped: [...stamped.keys()],
      changelog,
    },
    writes: new Map<string, string>([
      ...computed,
      ...[...stamped].map(
        ([file, text]) => [join(options.root, file), text] as [string, string],
      ),
    ]),
    written,
    afterVersion,
  };
}

/**
 * The consumer-actions record the new changelog derives, when the repository
 * keeps one and it changes; throws on a declaration the record cannot read.
 */
function recordWrite(
  options: ReleaseOptions,
  changelog: string,
): [string, string][] {
  const path = options.config.consumerActionsRecord;
  if (path === null) return [];
  const update = recordUpdate(options.root, path, changelog, options.format);
  if (!update.ok) throw new MalformedNotes(update.failure.reason);
  return update.value === null
    ? []
    : [[join(options.root, path), update.value]];
}

/** Write a plan's files, unless the run is a dry one. */
function writeFiles(options: ReleaseOptions, { writes }: Plan): void {
  if (options.dryRun) return;
  for (const [path, text] of writes) {
    // The record may be the first file in its folder.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

/** Delete the notes a plan wrote in, unless the run is a dry one. */
function deleteNotes(options: ReleaseOptions, { written }: Plan): void {
  if (options.dryRun) return;
  for (const note of written) rmSync(join(options.root, note.file));
}

/**
 * Write the notes in and delete them; throws on a malformed note. Every file
 * is computed and checked before the first is written, so a refusal leaves
 * the repository as it was.
 */
export async function release(options: ReleaseOptions): Promise<ReleaseResult> {
  const planned = plan(options, true);
  writeFiles(options, planned);
  if (planned.afterVersion && !options.dryRun)
    await runAfterVersion(options.root, planned.afterVersion, options.env);
  // The notes go last: a failed command leaves them for the next run.
  deleteNotes(options, planned);
  return planned.result;
}

/**
 * The release step's own writes, without `after_version`: what the branch
 * check reproduces a release pull request with. It neither runs the command
 * nor asks whether it may, so it runs in any job.
 */
export function releaseWithoutAfterVersion(
  options: ReleaseOptions,
): ReleaseResult {
  const planned = plan(options, false);
  writeFiles(options, planned);
  deleteNotes(options, planned);
  return planned.result;
}

/**
 * Whether the release is the first: the changelog lists no release yet and
 * the version it replaces was never tagged, so there is nothing to compare
 * the new version with.
 */
function isFirstRelease(
  options: ReleaseOptions,
  changelog: string,
  previous: string,
): boolean {
  return (
    !releasedVersions(changelog, options.format).length &&
    !tagsOf(options.root).includes(`${options.tagPrefix}${previous}`)
  );
}

/**
 * The reference and the authors a note credits: its own `authors:` first,
 * else the history's; none when `changelog.authors` is off. Refused where the
 * format needs a person and the history has only bots.
 */
function creditFor(options: ReleaseOptions, note: ChangeNote) {
  const credit = creditOf(options.root, note.file);
  if (
    options.config.authors &&
    note.authors === null &&
    credit.committed &&
    !credit.authors.length
  )
    throw new MalformedNotes(
      `${note.file}: every commit that wrote it is by a bot, and a release credits people only: name them with \`authors:\` in the note's front matter`,
    );
  return {
    ...credit,
    authors: options.config.authors ? (note.authors ?? credit.authors) : [],
  };
}

/** A release has one notice; refuses, naming the notes, when two have one. */
function requireOneNotice(notes: ChangeNote[]): void {
  const withNotice = notes.filter((n) => n.lead);
  if (withNotice.length > 1)
    throw new MalformedNotes(
      `a release has one notice, a single sentence, but ${withNotice.map((n) => n.file).join(" and ")} each have a summary: keep one and put the other's point in an entry`,
    );
}

/**
 * Refuses a root whose whole history git cannot read: notes are written in
 * the order their merges landed, which a shallow clone, or a directory
 * outside git, cannot tell.
 */
function requireHistory(root: string): void {
  if (
    tryGit(root, ["rev-parse", "--is-shallow-repository"])?.trim() !== "false"
  )
    throw new ChangelogError(
      `${root} is not a git repository with its whole history, so the order the notes merged in cannot be told: run \`git fetch --unshallow\` first`,
    );
}

/** Each version file's path with its text moved from `previous` to `version`. */
function versionWrites(
  options: ReleaseOptions,
  previous: string,
  version: string,
): [string, string][] {
  if (options.version.kind !== "files") return [];
  const texts = new Map<string, string>();
  for (const file of options.version.files) {
    const path = join(options.root, file.path);
    const text = texts.get(path) ?? readFileSync(path, "utf8");
    texts.set(path, withVersion(file, text, previous, version));
  }
  return [...texts];
}

/** The files a placeholder's globs match, as repository paths; never a workflow. */
function filesOf(root: string, patterns: string[]): string[] {
  const files = patterns.flatMap((pattern) =>
    [...new Bun.Glob(pattern).scanSync({ cwd: root })].map((f) =>
      f.replaceAll("\\", "/"),
    ),
  );
  const workflow = files.find((f) => f.startsWith(".github/workflows/"));
  if (workflow)
    throw new ChangelogError(
      `${workflow}: a placeholder is never filled in a workflow, which the release may not change`,
    );
  return files;
}

/**
 * Each file holding a placeholder, with the placeholder replaced by
 * `version`.
 */
function stamp(
  root: string,
  placeholders: Placeholder[],
  version: string,
  computed: Map<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const { files, from, to } of placeholders)
    for (const file of filesOf(root, files)) {
      const text =
        out.get(file) ??
        computed.get(join(root, file)) ??
        readFileSync(join(root, file), "utf8");
      const replaced = text.replaceAll(
        from,
        to.replaceAll("{version}", version),
      );
      if (replaced !== text) out.set(file, replaced);
    }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

export async function main(): Promise<number> {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: "string" },
        date: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    return await runReleaseCommand({
      root: values.root ? resolve(values.root) : consumerRoot(),
      date: values.date,
      dryRun: values["dry-run"],
      json: values.json,
    });
  } catch (error) {
    fail(2, error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) runMain("release", main);

/**
 * The release step for the repository at `root`, as the command line runs
 * it; a repository without `changelog.file` is told so and nothing is
 * written. The exit status.
 */
export async function runReleaseCommand(command: {
  root: string;
  date?: string | undefined;
  dryRun?: boolean;
  json?: boolean;
  env?: Env;
}): Promise<number> {
  const resolved = loadResolved(command.root, command.env);
  if (resolved === null) {
    if (command.json)
      console.log(
        JSON.stringify({
          plugin: pluginVersion(),
          configured: false,
          version: null,
          previous: null,
          notes: [],
          waiting: [],
          stamped: [],
          changelog: null,
          release: null,
        }),
      );
    else
      console.log(
        `${banner("release")}\nrelease: not configured (no changelog.file in .config/jig.yaml), nothing to write`,
      );
    return 0;
  }
  const options: ReleaseOptions = {
    ...resolved,
    date: command.date,
    dryRun: command.dryRun ?? false,
    ...(command.env ? { env: command.env } : {}),
  };
  if (isMultiResolved(resolved))
    return runMultiRelease(options, command.json ?? false);
  return runRelease(options, command.json ?? false);
}

/** The sentence a human report ends with. */
function summary(options: ReleaseOptions, result: ReleaseResult): string {
  const { version, previous, notes, waiting } = result;
  if (notes.length)
    return `release: ${options.dryRun ? "would write" : "wrote"} ${notes.length} change note(s) into ${options.changelog}${version ? ` as ${version} (from ${previous})` : " under Unreleased"}`;
  return waiting.length
    ? `release: no change note asks for a release; ${waiting.length} wait for one`
    : "release: no change notes to write";
}

/** Run the release step and report it; the exit status for the command line. */
async function runRelease(
  options: ReleaseOptions,
  json: boolean,
): Promise<number> {
  let result: ReleaseResult;
  try {
    result = await release(options);
  } catch (error) {
    // An unreadable file is the caller's to report (exit 2); a note that
    // cannot be read or a step that failed is this run's (exit 1).
    if (errnoCode(error) !== undefined) throw error;
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const { version, previous, notes, waiting, stamped } = result;
  if (json)
    console.log(
      JSON.stringify({
        plugin: pluginVersion(),
        configured: true,
        version,
        previous,
        notes,
        waiting,
        stamped,
        changelog: options.changelog,
        release: options.config.release,
      }),
    );
  else console.log(`${banner("release")}\n${summary(options, result)}`);
  return 0;
}
