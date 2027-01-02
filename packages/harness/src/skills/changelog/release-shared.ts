// Shared release-step options, date validation, and `after_version` runner
// used by both single-product (`release.ts`) and multi-product
// (`multi-release.ts`) releases.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeNote } from "../../../../../plugin/shared/changelog/change-notes.ts";
import type {
  Placeholder,
  Resolved,
} from "../../../../../plugin/shared/changelog/config.ts";
import { ChangelogError } from "../../../../../plugin/shared/changelog/errors.ts";
import { gitEnv } from "../../../../../plugin/shared/changelog/notes-dir.ts";
import {
  type VersionSource,
  withVersion,
} from "../../../../../plugin/shared/changelog/versions.ts";
import { run } from "../../../../../plugin/shared/proc.ts";
import {
  AFTER_VERSION_TIMEOUT_ENV,
  DEFAULT_AFTER_VERSION_TIMEOUT_SEC,
} from "../../../../../plugin/shared/repo-commands.ts";
import {
  currentIso,
  isCalendarDate,
} from "../../../../../plugin/shared/time.ts";

export type ReleaseEnv = Record<string, string | undefined>;

export interface ReleaseOptions extends Resolved {
  /** The release date; today in UTC by default. */
  date?: string | undefined;
  /** Report what would be written without writing it. */
  dryRun?: boolean;
  /** The environment the `after_version` command and its guard read; this process's by default. */
  env?: ReleaseEnv;
}

/** The environment variable that lets `after_version` run inside a CI job. */
export const AFTER_VERSION_IN_CI = "JIG_AFTER_VERSION_IN_CI";

/** The environment variable that bounds `after_version`, in seconds. */
export const AFTER_VERSION_TIMEOUT = AFTER_VERSION_TIMEOUT_ENV;

/** How long `after_version` may run when the environment does not say. */
const AFTER_VERSION_TIMEOUT_DEFAULT_SEC = DEFAULT_AFTER_VERSION_TIMEOUT_SEC;

/** The `after_version` deadline in `env`, in seconds; throws on a value that is not one. */
function afterVersionTimeoutSec(env: ReleaseEnv): number {
  const raw = env[AFTER_VERSION_TIMEOUT];
  if (raw === undefined || raw === "") return AFTER_VERSION_TIMEOUT_DEFAULT_SEC;
  const seconds = /^[0-9]+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
  // setTimeout-style deadlines overflow past 2^31 - 1 milliseconds.
  if (seconds < 1 || seconds * 1000 > 2_147_483_647)
    throw new ChangelogError(
      `${AFTER_VERSION_TIMEOUT} must be a whole number of seconds from 1 to 2147483, not ${JSON.stringify(raw)}`,
    );
  return seconds;
}

/** Whether `date` is a real calendar day written YYYY-MM-DD. */
export function isCalendarDay(date: string): boolean {
  return isCalendarDate(date);
}

/**
 * The release date: `date` when it is a real calendar day written
 * YYYY-MM-DD, today in UTC when none is given. Throws otherwise.
 */
export function releaseDateOf(date: string | undefined): string {
  if (date === undefined) return currentIso().slice(0, 10);
  if (!isCalendarDay(date))
    throw new ChangelogError(
      `the release date must be a calendar day written YYYY-MM-DD, not ${JSON.stringify(date)}`,
    );
  return date;
}

/** The variables CI services set in a job; any one set to something but `false` or `0` marks a CI job. */
const CI_MARKERS = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "TF_BUILD",
  "JENKINS_URL",
] as const;

/** The CI markers `env` sets. */
const ciMarkers = (env: ReleaseEnv): string[] =>
  CI_MARKERS.filter((name) => {
    const value = env[name];
    return value !== undefined && value !== "" && !/^(false|0)$/i.test(value);
  });

/**
 * `after_version` is the repository's own command. Inside a CI job (any of
 * the CI markers above) it would run beside whatever that job can reach, a key
 * that pushes the release included, so it runs there only when the job says it
 * holds none. Its deadline is checked here too, before any file is written.
 */
export function requireAfterVersionAllowed(
  env: ReleaseEnv = process.env,
): void {
  if (ciMarkers(env).length && env[AFTER_VERSION_IN_CI] !== "1")
    throw new ChangelogError(
      `changelog.after_version is a command of the repository's, and this is a CI job (${ciMarkers(env).join(", ")} set), which may hold the key that pushes the release: run the release in a job that holds none and set ${AFTER_VERSION_IN_CI}=1 there, or leave after_version out`,
    );
  afterVersionTimeoutSec(env);
}

/**
 * Run `after_version` through the platform shell, from the root, in `env`: the
 * environment the CI check above read, so what it allowed is what runs.
 */
export async function runAfterVersion(
  root: string,
  command: string,
  env: ReleaseEnv = process.env,
): Promise<void> {
  const timeoutSec = afterVersionTimeoutSec(env);
  const argv =
    process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", `(${command}) 1>&2`]
      : ["sh", "-c", `exec 1>&2\n${command}`];
  const result = await run(argv, {
    cwd: root,
    env: gitEnv(env),
    stdout: "ignore",
    stderr: "inherit",
    timeoutSec,
    reapGroup: true,
  });
  if (result.code !== 0 || result.groupSurvived) {
    const why = result.timedOut
      ? `still running after ${timeoutSec}s, stopped; ${AFTER_VERSION_TIMEOUT} sets the bound`
      : result.spawnFailed
        ? result.stderr
        : result.code !== 0
          ? `exit ${result.code}`
          : "it returned with a process still running in the background, stopped; wait for it inside the command";
    throw new ChangelogError(
      `changelog.after_version \`${command}\` failed (${why}); the files it follows are written and the notes are still in place: discard the changes and fix it`,
    );
  }
}

export class MalformedNotes extends Error {}

/** A release has one notice; refuses, naming the notes, when two have one. */
export function requireOneNotice(notes: readonly ChangeNote[]): void {
  const withNotice = notes.filter((n) => n.lead);
  if (withNotice.length > 1)
    throw new MalformedNotes(
      `a release has one notice, a single sentence, but ${withNotice.map((n) => n.file).join(" and ")} each have a summary: keep one and put the other's point in an entry`,
    );
}

/** Each version file's path with its text moved from `previous` to `version`. */
export function versionFileWrites(
  root: string,
  versionSource: VersionSource,
  previous: string,
  version: string,
  existing?: ReadonlyMap<string, string>,
): [string, string][] {
  if (versionSource.kind !== "files") return [];
  const texts = new Map<string, string>();
  for (const file of versionSource.files) {
    const path = join(root, file.path);
    const text =
      texts.get(path) ?? existing?.get(path) ?? readFileSync(path, "utf8");
    texts.set(path, withVersion(file, text, previous, version));
  }
  return [...texts];
}

/** The files a placeholder's globs match, as repository paths; never a workflow. */
function placeholderFiles(root: string, patterns: readonly string[]): string[] {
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

/** Each file holding a placeholder, with the placeholder replaced by `version`. */
export function stampPlaceholders(
  root: string,
  placeholders: readonly Placeholder[],
  version: string,
  computed: ReadonlyMap<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const { files, from, to } of placeholders)
    for (const file of placeholderFiles(root, files)) {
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
