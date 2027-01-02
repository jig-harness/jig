// Shared tag-planning types and primitives used by both single-product
// (`tag.ts`) and multi-product (`multi-tag.ts`) tag plans.
import { overlayAt } from "../../../../../plugin/shared/changelog/config.ts";
import {
  ChangelogError,
  ConfigurationError,
} from "../../../../../plugin/shared/changelog/errors.ts";
import {
  type Format,
  releasedVersions,
} from "../../../../../plugin/shared/changelog/formats.ts";
import type {
  CommitCheck,
  Hosting,
  RequiredCheck,
} from "../../../../../plugin/shared/changelog/hosting.ts";
import {
  fileAt,
  readGit as git,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import { valueAt } from "../../../../../plugin/shared/config-layers.ts";
import { isDistinctNameList } from "../../../../../plugin/shared/guards.ts";

export type TagState =
  | "ready"
  | "pending"
  | "rerun"
  | "failed"
  | "imported"
  | "manual";

/** What one required check says on the releasing commit. */
export interface CheckVerdict {
  name: string;
  verdict: "passed" | "failed" | "pending" | "missing" | "rerun";
  /** One phrase for a person. */
  detail: string;
  url?: string;
  /** The workflow run to run again, for a `rerun` verdict. */
  run?: number;
}

/** A released version origin has no tag for. */
export interface TagEntry {
  /** Product name in multi-product repositories; omitted in single-product mode. */
  product?: string;
  version: string;
  tag: string;
  /** The releasing commit. */
  commit: string;
  state: TagState;
  /** One sentence for a person. */
  detail: string;
  checks: CheckVerdict[];
  /** The workflow runs `--rerun` runs again, for state `rerun`. */
  rerun: number[];
  /**
   * The older version's tag this one waits for: its own checks passed, but
   * it is held back (state `pending`) until that one is tagged or fails.
   */
  waitsFor?: string;
}

/** A tag the push job creates: an annotated tag `tag` on `commit`, saying `message`. */
export interface ReadyTag {
  tag: string;
  commit: string;
  message: string;
}

export interface TagPlan {
  plugin: string | null;
  configured: true;
  /** The integration branch, and the revision of it that was read. */
  branch: string;
  ref: string;
  tagPrefix: string | null;
  /** The newest `<tagPrefix>x.y.z` tag on origin; only newer releases can be tagged automatically. */
  newestTag: string | null;
  /** Null when no version was owed a tag, so none were read. */
  requiredChecks: {
    source: "configuration" | "branch rules";
    names: string[];
  } | null;
  /** Every version owed a tag, oldest first. */
  versions: TagEntry[];
  /** The `ready` versions' tags, oldest first: what the push job creates. */
  ready: ReadyTag[];
  /** What `--rerun` asked for; empty without it. */
  reruns: { run: number; requested: boolean; detail?: string }[];
}

/** How the plan reads what lies outside the repository's history. */
export interface PlanSources {
  hosting: Hosting | null;
  /** Origin's tag names; `originTags` unless a test answers. */
  tags?: (root: string, prefix: string) => Set<string>;
}

/** How long git may take to ask origin, credential helper included. */
const REMOTE_TIMEOUT_MS = 60_000;

/**
 * The tag names on origin, read from origin itself, so this clone's tags (one
 * whose push failed among them) count for nothing.
 */
export function originTags(root: string, prefix: string): Set<string> {
  const listing = git(
    root,
    ["ls-remote", "--tags", "origin", ...(prefix ? [`${prefix}*`] : [])],
    REMOTE_TIMEOUT_MS,
  );
  const names = new Set<string>();
  for (const line of listing.split("\n")) {
    const name = /^\S+\trefs\/tags\/(.+?)(?:\^\{\})?$/.exec(line)?.[1];
    if (name) names.add(name);
  }
  return names;
}

/**
 * Each version's releasing commit: the first commit, oldest first, on
 * `ref`'s first-parent line whose `file` has its heading, with how many
 * release headings that commit added at once.
 */
export function releasingCommits(
  root: string,
  ref: string,
  file: string,
  format: Format,
  versions: readonly string[],
): Map<string, { commit: string; added: number }> {
  const wanted = new Set(versions);
  const found = new Map<string, { commit: string; added: number }>();
  const commits = git(root, [
    "log",
    "--first-parent",
    "--reverse",
    "--format=%H",
    ref,
    "--",
    file,
  ])
    .split("\n")
    .filter(Boolean);
  let before = new Set<string>();
  for (const commit of commits) {
    const text = fileAt(root, commit, file);
    const now = new Set(text === null ? [] : releasedVersions(text, format));
    const added = [...now].filter((v) => !before.has(v));
    for (const version of added)
      if (wanted.has(version) && !found.has(version))
        found.set(version, { commit, added: added.length });
    if (found.size === wanted.size) break;
    before = now;
  }
  return found;
}

function configuredChecks(root: string, ref: string): string[] | undefined {
  return overlayAt(root, ref, (parsed) => {
    const value = parsed ? valueAt(parsed, "ci.required_checks") : undefined;
    if (value === undefined || value === null) return undefined;
    if (!isDistinctNameList(value))
      throw new ConfigurationError(
        "ci.required_checks must be a list of distinct nonempty check names",
      );
    return value;
  });
}

const RANK: Record<CheckVerdict["verdict"], number> = {
  passed: 0,
  pending: 1,
  missing: 1,
  rerun: 2,
  failed: 3,
};

function verdictOf(check: CommitCheck, rerunFailedGates: number): CheckVerdict {
  const url = check.url ? { url: check.url } : {};
  const base = { name: check.name, ...url };
  if (check.outcome === "passed")
    return { ...base, verdict: "passed", detail: check.conclusion };
  if (check.outcome === "failed") {
    const run = check.run;
    if (run && !run.completed)
      return {
        ...base,
        verdict: "pending",
        detail: `failed, in workflow run ${run.id}, which is still going`,
      };
    if (run && run.attempt <= rerunFailedGates)
      return {
        ...base,
        verdict: "rerun",
        detail: `failed; workflow run ${run.id} is run again (${run.attempt}/${rerunFailedGates} retries)`,
        run: run.id,
      };
    return { ...base, verdict: "failed", detail: check.conclusion };
  }
  if (check.outcome === "pending")
    return { ...base, verdict: "pending", detail: check.conclusion };
  const run = check.run;
  if (!run)
    return {
      ...base,
      verdict: "failed",
      detail:
        "cancelled, and no workflow run reported it, so it cannot be run again",
    };
  if (!run.completed)
    return {
      ...base,
      verdict: "pending",
      detail: `cancelled, in workflow run ${run.id}, which is still going`,
    };
  if (run.attempt > 1)
    return {
      ...base,
      verdict: "failed",
      detail: `cancelled again after workflow run ${run.id} was run again`,
    };
  return {
    ...base,
    verdict: "rerun",
    detail: `cancelled; workflow run ${run.id} is run again once`,
    run: run.id,
  };
}

/**
 * What a required check says on the commit: the worst of its results.
 */
export function judgeCheck(
  required: RequiredCheck,
  checks: readonly CommitCheck[],
  rerunFailedGates = 1,
): CheckVerdict {
  const named = checks.filter((c) => c.name === required.name);
  const results = required.apps.length
    ? required.apps.map((app) => {
        const found = named.find(
          (c) => c.kind === "check-run" && c.app === app,
        );
        return found
          ? verdictOf(found, rerunFailedGates)
          : ({
              name: required.name,
              verdict: "missing",
              detail: `not reported by app ${app}`,
            } satisfies CheckVerdict);
      })
    : named.map((check) => verdictOf(check, rerunFailedGates));
  if (results.length === 0)
    return { name: required.name, verdict: "missing", detail: "not reported" };
  return results.reduce((worst, r) =>
    RANK[r.verdict] > RANK[worst.verdict] ? r : worst,
  );
}

function stateOf(verdicts: readonly CheckVerdict[]): {
  state: Exclude<TagState, "imported" | "manual">;
  detail: string;
} {
  const names = (v: CheckVerdict["verdict"][]) =>
    verdicts
      .filter((c) => v.includes(c.verdict))
      .map((c) => c.name)
      .join(", ");
  if (verdicts.some((c) => c.verdict === "failed"))
    return { state: "failed", detail: `failed: ${names(["failed"])}` };
  if (verdicts.some((c) => c.verdict === "rerun"))
    return {
      state: "rerun",
      detail: `to be run again: ${names(["rerun"])}`,
    };
  if (verdicts.some((c) => c.verdict === "pending" || c.verdict === "missing"))
    return {
      state: "pending",
      detail: `waiting for: ${names(["pending", "missing"])}`,
    };
  return {
    state: "ready",
    detail: verdicts.length
      ? "every required check passed"
      : "no check is required (ci.required_checks is [])",
  };
}

/** The required checks the plan holds a releasing commit to, and where they came from. */
export function requiredChecksFor(
  root: string,
  branch: string,
  ref: string,
  hosting: Hosting | null,
): { source: "configuration" | "branch rules"; checks: RequiredCheck[] } {
  const configured = configuredChecks(root, ref);
  if (configured !== undefined)
    return {
      source: "configuration",
      checks: configured.map((name) => ({ name, apps: [] })),
    };
  if (!hosting)
    throw new ChangelogError(
      "no required checks known: the repository's host has no adapter to read the branch's rules from; list them in ci.required_checks in .config/jig.yaml",
    );
  const derived = hosting.requiredChecks(branch);
  if (!derived.known)
    throw new ChangelogError(
      `cannot read the checks ${branch}'s rules require (${derived.detail}); retry, or list them in ci.required_checks in .config/jig.yaml`,
    );
  if (derived.value.length === 0)
    throw new ConfigurationError(
      `no required checks known: ${branch}'s rules require none, and ci.required_checks is not set. List the checks a release must pass in ci.required_checks in .config/jig.yaml, or set it to [] to tag without any`,
    );
  return { source: "branch rules", checks: derived.value };
}

/**
 * Hold back each version whose own checks passed while an older owed version
 * is still `pending` or `rerun`, then list the `ready` tags oldest first.
 */
export function settleEntries(entries: TagEntry[]): ReadyTag[] {
  let waiting: TagEntry | undefined;
  for (const v of entries) {
    if (v.waitsFor !== undefined) {
      v.state = "ready";
      v.detail = stateOf(v.checks).detail;
      delete v.waitsFor;
    }
    if (v.state === "ready" && waiting) {
      v.state = "pending";
      v.waitsFor = waiting.tag;
      v.detail = `every required check passed; waits for ${waiting.tag} (${waiting.state}), which is tagged first`;
    } else if (!waiting && (v.state === "pending" || v.state === "rerun"))
      waiting = v;
  }
  return entries
    .filter((v) => v.state === "ready")
    .map((v) => ({ tag: v.tag, commit: v.commit, message: v.tag }));
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** The newest version among origin's `<prefix>x.y.z` tags; null when it has none. */
export function newestTag(tags: Set<string>, prefix: string): string | null {
  const versions = [...tags]
    .filter((t) => t.startsWith(prefix))
    .map((t) => t.slice(prefix.length))
    .filter((v) => VERSION.test(v));
  return versions.toSorted((a, b) => Bun.semver.order(b, a))[0] ?? null;
}

/** Every released version without a tag on origin, oldest first. */
export function owedVersions(
  released: readonly string[],
  tagged: Set<string>,
  prefix: string,
): string[] {
  return released
    .filter((v) => !tagged.has(`${prefix}${v}`))
    .toSorted((a, b) => Bun.semver.order(a, b));
}

/** Reads a commit's checks from `hosting`, each commit once. */
export function commitChecksReader(
  hosting: Hosting | null,
  required: readonly RequiredCheck[],
): (commit: string) => CommitCheck[] {
  const checksOf = new Map<string, CommitCheck[]>();
  return (commit) => {
    const known = checksOf.get(commit);
    if (known) return known;
    if (!hosting)
      throw new ChangelogError(
        `cannot read the checks of ${commit}: the repository's host has no adapter`,
      );
    const answer = hosting.commitChecks(commit, required);
    if (!answer.known)
      throw new ChangelogError(
        `cannot read the checks of ${commit.slice(0, 7)} (${answer.detail})`,
      );
    checksOf.set(commit, answer.value);
    return answer.value;
  };
}

/**
 * The plan's entry for `version`, released by `found.commit`.
 */
function entryFor(
  version: string,
  tag: string,
  found: { commit: string; added: number },
  judge: () => CheckVerdict[],
): TagEntry {
  const { commit, added } = found;
  if (added > 1)
    return {
      version,
      tag,
      commit,
      state: "imported",
      detail: `its heading arrived with ${added - 1} other release heading(s) in one commit, so no commit released it: tag it by hand if it is owed a tag`,
      checks: [],
      rerun: [],
    };
  const verdicts = judge();
  const { state, detail } = stateOf(verdicts);
  return {
    version,
    tag,
    commit,
    state,
    detail,
    checks: verdicts,
    rerun: [
      ...new Set(
        verdicts.flatMap((v) =>
          v.verdict === "rerun" && v.run !== undefined ? [v.run] : [],
        ),
      ),
    ],
  };
}

/** A version's line of the plan, each of its checks that did not pass beneath it. */
export function describeTagEntry(v: TagEntry): string[] {
  return [
    `${v.tag}  ${v.state}  ${v.commit.slice(0, 12)}  ${v.detail}`,
    ...v.checks
      .filter((c) => c.verdict !== "passed")
      .map(
        (c) =>
          `  ${c.name}: ${c.verdict} (${c.detail})${c.url ? ` ${c.url}` : ""}`,
      ),
  ];
}

/** Versions owed a tag that are eligible for automatic tagging. */
export function automaticOwedVersions(
  released: readonly string[],
  owed: readonly string[],
  newest: string | null,
): Set<string> {
  const latest = released.toSorted((a, b) => Bun.semver.order(b, a))[0];
  return new Set(
    owed.filter((version) =>
      newest === null
        ? version === latest
        : Bun.semver.order(version, newest) > 0,
    ),
  );
}

/** Build tag plan entries for every owed version. */
export function buildTagEntries(options: {
  owed: readonly string[];
  prefix: string;
  ref: string;
  releasing: ReadonlyMap<string, { commit: string; added: number }>;
  automatic: ReadonlySet<string>;
  requiredChecks: readonly RequiredCheck[];
  checksOf: (commit: string) => CommitCheck[];
  rerunFailedGates: number;
  product?: string;
}): TagEntry[] {
  const {
    owed,
    prefix,
    ref,
    releasing,
    automatic,
    requiredChecks,
    checksOf,
    rerunFailedGates,
    product,
  } = options;
  return owed.map((version) => {
    const tag = `${prefix}${version}`;
    const found = releasing.get(version);
    if (!found)
      throw new ChangelogError(
        `${tag}: no commit on ${ref}'s first-parent line has its heading, which the branch's changelog holds`,
      );
    const base = automatic.has(version)
      ? entryFor(version, tag, found, () =>
          requiredChecks.map((r) =>
            judgeCheck(r, checksOf(found.commit), rerunFailedGates),
          ),
        )
      : {
          version,
          tag,
          commit: found.commit,
          state: "manual" as const,
          detail: "outside automatic tagging eligibility; tag it by hand",
          checks: [],
          rerun: [],
        };
    return product === undefined ? base : { product, ...base };
  });
}
