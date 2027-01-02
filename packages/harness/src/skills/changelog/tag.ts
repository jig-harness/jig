// Which released versions can be tagged now: the plan the `tag` job follows.
// A version is tagged on the commit that released it and on no other: the
// first commit on the integration branch's first-parent line (its own
// history, without the commits of the branches merged into it) whose
// changelog has that version's heading. It is tagged once every required
// check on that commit itself has passed; a later commit's success never
// stands in for it.
//
// Every release heading without its tag on origin is owed a tag, including
// releases older than origin's newest tag. Older releases stay `manual`:
// only versions newer than the newest tag (or the newest release when no tag
// exists) can be tagged automatically. Versions are tagged oldest first:
// a version whose checks passed waits while an older owed version is
// `pending` or `rerun`. An older `failed` version holds nothing back and
// remains listed for a person until tagged.
// Each version owed gets one state:
//   ready     every required check passed and no older owed version is
//             still pending or to be run again: the tag can be made
//   pending   a required check is still queued or running, or has not
//             reported yet; or every check passed and the version waits
//             for an older one (`waitsFor` names its tag)
//   rerun     a cancelled check has its single retry left, or a failed
//             check has retries left under release.rerun_failed_gates
//   failed    a required check failed with no retries left, or was cancelled
//             again after its workflow run's first attempt, or outside a
//             workflow run that can be run again, or the hosting service
//             refused to run it again (GitHub refuses a run older than 30
//             days): left untagged for a person
//   manual    outside automatic tagging eligibility: left for a person
//   imported  its heading arrived in one commit with other release headings
//             (a changelog brought in with its history), so no commit
//             released it: tagged by hand when it is owed a tag at all
//
// The required checks are `ci.required_checks` when the repository's
// `.config/jig.yaml` on the integration branch sets it (`[]` means none),
// else the checks the branch's rules require (classic protection and
// rulesets together). With neither the plan fails closed: no required checks
// known.
//
// The changelog, the `changelog:` and `ci.required_checks` configuration and
// the history are read from the integration branch, the repository's own
// file only (no person's settings, no environment variable), and the tags
// from origin, never from the working tree or this clone's tags. A shallow clone is refused: its oldest
// commit would read as the one that released every version it already names.
// It makes no tag: the template's push job creates the tags of the plan's
// `ready` list through the hosting service's API, running nothing from the
// repository.
//
// Usage: bun tag.ts [--root <dir>] [--json] [--rerun]
//   --json   print the plan as JSON: { plugin, configured, branch, ref,
//            tagPrefix, newestTag, requiredChecks: { source, names },
//            versions: [...], ready: [{ tag, commit, message }],
//            reruns: [...] }
//   --rerun  run eligible failed or cancelled workflow runs again
//            (state `rerun`); needs a token allowed to re-run workflows
// Without --rerun it writes nothing and asks the hosting service only to read.
// Exit: 0 a plan was made (also when nothing is owed a tag, and when the
// repository has not turned the skill on); 1 a version failed: its releasing
// commit failed its required checks, or a re-run it needed was refused (the
// plan is still printed in full, its `ready` list included); 2 a usage
// error, an invalid configuration, a shallow clone, no required checks known,
// or something git or the hosting service could not answer.
import { parseArgs } from "node:util";
import { resolve as resolvePath } from "node:path";
import { fail, runMain } from "../../../../../plugin/shared/cli.ts";
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import { banner } from "../../shared/changelog/banner.ts";
import {
  integrationBranch,
  remoteRef,
} from "../../../../../plugin/shared/changelog/branches.ts";
import {
  configAtBase,
  loadChangelogConfig,
  type Resolved,
  resolve,
} from "../../../../../plugin/shared/changelog/config.ts";
import { ChangelogError } from "../../../../../plugin/shared/changelog/errors.ts";
import { releasedVersions } from "../../../../../plugin/shared/changelog/formats.ts";
import {
  type Hosting,
  hostingFor,
} from "../../../../../plugin/shared/changelog/hosting.ts";
import {
  describeMultiPlan,
  isMultiTagPlan,
  planMultiTags,
  settleMultiPlan,
} from "./multi-tag.ts";
import {
  type CheckVerdict,
  commitChecksReader,
  describeTagEntry,
  entryFor,
  judgeCheck,
  newestTag,
  originTags,
  owedVersions,
  type PlanSources,
  type ReadyTag,
  releasingCommits,
  requiredChecksFor,
  settleEntries,
  type TagEntry,
  type TagPlan,
  type TagState,
} from "./tag-plan.ts";
import {
  fileAt,
  readGit as git,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";

type Env = Record<string, string | undefined>;

export {
  type CheckVerdict,
  judgeCheck,
  newestTag,
  originTags,
  owedVersions,
  type PlanSources,
  type ReadyTag,
  releasingCommits,
  type TagEntry,
  type TagPlan,
  type TagState,
};

/** Refuse a shallow clone, whose history does not reach the releasing commits. */
function refuseShallow(root: string): void {
  if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false")
    throw new ChangelogError(
      `${root} is a shallow clone, so the commit that released each version cannot be told: fetch the full history (\`git fetch --unshallow origin\`, or \`fetch-depth: 0\` in CI)`,
    );
}

/**
 * The plan for the repository at `root`: each released version origin has no
 * tag for, with its releasing commit and state. Null when the integration
 * branch's configuration does not turn the skill on. Throws a
 * `ConfigurationError` for a configuration it refuses, and a `ChangelogError`
 * for anything it cannot read.
 */
export function planTags(
  root: string,
  sources: PlanSources,
  env: Env = process.env,
): TagPlan | null {
  const { hosting } = sources;
  const branch = integrationBranch(root, env, hosting);
  if (branch === null)
    throw new ChangelogError(
      "cannot tell the integration branch: set repository.base_branch, or give the clone an origin/HEAD",
    );
  const ref = remoteRef(root, branch);
  refuseShallow(root);
  const config = configAtBase(root, ref);
  if (config === null) return null;
  const resolved: Resolved = resolve(root, config, (path) =>
    fileAt(root, ref, path),
  );
  if (resolved.products !== undefined)
    return planMultiTags(root, resolved, branch, ref, sources);
  const prefix = resolved.tagPrefix;
  const changelog = fileAt(root, ref, resolved.changelog) ?? "";
  const tagged = (sources.tags ?? originTags)(root, prefix);
  const newest = newestTag(tagged, prefix);
  const released = releasedVersions(changelog, resolved.format);
  const owed = owedVersions(released, tagged, prefix);
  const plan: TagPlan = {
    plugin: pluginVersion(),
    configured: true,
    branch,
    ref,
    tagPrefix: prefix,
    newestTag: newest === null ? null : `${prefix}${newest}`,
    requiredChecks: null,
    versions: [],
    ready: [],
    reruns: [],
  };
  if (owed.length === 0) return plan;
  const releasing = releasingCommits(
    root,
    ref,
    resolved.changelog,
    resolved.format,
    owed,
  );
  const latest = released.toSorted((a, b) => Bun.semver.order(b, a))[0];
  const automatic = new Set(
    owed.filter((version) =>
      newest === null
        ? version === latest
        : Bun.semver.order(version, newest) > 0,
    ),
  );
  const required =
    automatic.size > 0 ? requiredChecksFor(root, branch, ref, hosting) : null;
  if (required !== null)
    plan.requiredChecks = {
      source: required.source,
      names: required.checks.map((c) => c.name),
    };
  const checksOf = commitChecksReader(hosting, required?.checks ?? []);
  plan.versions = owed.map((version) => {
    const tag = `${prefix}${version}`;
    const found = releasing.get(version);
    if (!found)
      throw new ChangelogError(
        `${tag}: no commit on ${ref}'s first-parent line has its heading, which the branch's changelog holds`,
      );
    if (!automatic.has(version))
      return {
        version,
        tag,
        commit: found.commit,
        state: "manual",
        detail: "outside automatic tagging eligibility; tag it by hand",
        checks: [],
        rerun: [],
      };
    return entryFor(version, tag, found, () =>
      (required?.checks ?? []).map((r) =>
        judgeCheck(r, checksOf(found.commit), config.release.rerunFailedGates),
      ),
    );
  });
  settle(plan);
  return plan;
}

function settle(plan: TagPlan): void {
  if (isMultiTagPlan(plan)) {
    settleMultiPlan(plan);
    return;
  }
  plan.ready = settleEntries(plan.versions);
}

/**
 * Run each `rerun` version's eligible workflow runs again, each run once;
 * records what was asked. A version whose re-run was refused fails, with the
 * reason: it stays untagged for a person, and the other versions' plan holds.
 */
async function rerunCancelled(plan: TagPlan, hosting: Hosting): Promise<void> {
  const runs = new Set(
    plan.versions.flatMap((v) => (v.state === "rerun" ? v.rerun : [])),
  );
  const refusals = new Map<number, string>();
  for (const run of runs) {
    const refused = await hosting.rerun(run);
    if (refused !== null) refusals.set(run, refused);
    plan.reruns.push(
      refused === null
        ? { run, requested: true }
        : { run, requested: false, detail: refused },
    );
  }
  for (const v of plan.versions) {
    const refused = v.rerun.filter((run) => refusals.has(run));
    if (v.state !== "rerun" || refused.length === 0) continue;
    v.state = "failed";
    v.detail = `a check could not be run again: ${refused.map((run) => `workflow run ${run} (${refusals.get(run)})`).join(", ")}`;
  }
  settle(plan);
}

/** The plan as a person reads it. */
function describePlan(plan: TagPlan): string[] {
  const lines = [
    banner("tag"),
    `integration branch: ${plan.branch} (${plan.ref})`,
  ];
  if (plan.newestTag !== null)
    lines.push(`newest tag on origin: ${plan.newestTag}`);
  if (plan.versions.length === 0) {
    lines.push("nothing to tag: no released version owed a tag lacks one");
    return lines;
  }
  if (plan.requiredChecks)
    lines.push(
      `required checks (${plan.requiredChecks.source}): ${plan.requiredChecks.names.join(", ") || "none"}`,
    );
  lines.push(...plan.versions.flatMap(describeTagEntry));
  for (const r of plan.reruns)
    lines.push(
      r.requested
        ? `re-run requested: workflow run ${r.run}`
        : `re-run refused: workflow run ${r.run} (${r.detail})`,
    );
  return lines;
}

/** Make the plan for the repository at `root` and report it; the exit status for the command line. */
export async function runTag(
  root: string,
  options: { json: boolean; rerun: boolean },
  env: Env = process.env,
  sources: PlanSources = { hosting: hostingFor(root) },
): Promise<number> {
  // A repository that has not turned the skill on is told so before the
  // integration branch is looked for, which it may not be able to name.
  const plan =
    loadChangelogConfig(root, env) === null
      ? null
      : planTags(root, sources, env);
  if (plan === null) {
    console.log(
      options.json
        ? JSON.stringify({ plugin: pluginVersion(), configured: false })
        : `${banner("tag")}\nnot configured (no changelog.file in .config/jig.yaml)`,
    );
    return 0;
  }
  if (options.rerun && sources.hosting)
    await rerunCancelled(plan, sources.hosting);
  if (options.json) console.log(JSON.stringify(plan));
  else
    for (const line of isMultiTagPlan(plan)
      ? describeMultiPlan(plan)
      : describePlan(plan))
      console.log(line);
  return plan.versions.some((v) => v.state === "failed") ? 1 : 0;
}

export async function main(): Promise<number> {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: "string" },
        json: { type: "boolean", default: false },
        rerun: { type: "boolean", default: false },
      },
    });
    return await runTag(
      values.root ? resolvePath(values.root) : consumerRoot(),
      {
        json: values.json,
        rerun: values.rerun,
      },
    );
  } catch (error) {
    fail(2, error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) runMain("tag", main);
