import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  gitIn,
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "../autonomy.ts";
import {
  type LayeredConfig,
  nonEmpty,
  type RepositoryConfigSnapshot,
  valueAt,
} from "../config-layers.ts";
import { consumerRoot, layeredConfig, OVERLAY_RELPATH } from "../consumer.ts";
import { JigError } from "../errors.ts";
import { insideTop } from "../repository-path.ts";

/** Integration branch resolved by the driver for a stacked pull request. */
export const POLICY_INTEGRATION_BRANCH = "DRIVE_PR_POLICY_INTEGRATION_BRANCH";

/** Repository settings that control the drive's judgment or pre-push checks. */
export const DRIVE_JUDGMENT_FIELDS: ReadonlySet<string> = new Set([
  "review.reviewer_app",
  "review.reviewer_check_pattern",
  "review.reviewer_evidence",
  "review.bots",
  "review.sticky_marker",
  "review.reviewed_sha_marker",
  "review.skip_notice_marker",
  "review.scanner_apps",
  "review.code_scanning_severities",
  "pull_requests.mark_ready",
  "review.severity_formats",
  "ci.required_checks",
  "ci.hold_label",
  "drive.max_total_rounds",
  "drive.max_wall_clock_hours",
  "drive.ci_repair_rounds",
  "drive.pass_deadline_retries",
  "drive.pass_transport_retries",
  "gates.command",
  "drive.validation_plan_command",
  "drive.change_areas_catalog",
]);

/** What the round gate measures growth by: read from the same commit (`growth-config.ts`). */
const GROWTH_FIELDS = [
  "pull_requests.size_budget",
  "drive.growth_rounds",
  "drive.growth_ratio",
  "drive.growth_floor_lines",
];

let cached:
  | {
      root: string;
      commit: string;
      path: string;
      snapshot: RepositoryConfigSnapshot;
    }
  | undefined;

const named = (variable: string) => (process.env[variable] ?? "").trim();

/**
 * Whether the drive's pull request is stacked: its base is not the
 * integration branch. Nobody has reviewed the layer below yet, so it may not
 * choose the reviewer, the checks or the limits of the layers above it. The
 * integration branch judges them all, as it judges the layer below.
 */
export function drivesStackedLayer(): boolean {
  return named(POLICY_BOUND_VARIABLE) !== "";
}

/**
 * The repository's configuration file as git names it, or `null` when
 * `JIG_OVERLAY` names a file outside the repository: that one is the host's
 * own, which no pull request can edit, and is read as it is.
 */
function repositoryFile(root: string): string | null {
  const overlay = nonEmpty(process.env.JIG_OVERLAY);
  return overlay === undefined
    ? OVERLAY_RELPATH
    : insideTop(root, resolve(overlay));
}

/**
 * Why the judging commit's lack of `path` cannot mean "nothing is
 * configured", or `null` when it does: a repository that has no configuration
 * yet. A file that somebody named, or that lies in the checkout unknown to
 * git, was meant to configure the drive. Without it the drive would ask for no
 * reviewer and no check.
 */
function absenceReason(root: string, path: string): string | null {
  if (nonEmpty(process.env.JIG_OVERLAY) !== undefined)
    return `JIG_OVERLAY names ${path}, which is not committed there`;
  if (!existsSync(join(root, path))) return null;
  const known = gitIn(root, ["ls-files", "--", path], process.env);
  if ("error" in known) return known.error;
  return known.out.trim() === ""
    ? `${path} is in the checkout, but git does not track it`
    : null;
}

/** The immutable repository layer: `path` at the commit that judges the pull request. */
function repositoryPolicy(
  root: string,
  path: string,
): RepositoryConfigSnapshot {
  const [variable, branch] = drivesStackedLayer()
    ? [POLICY_BOUND_VARIABLE, "integration"]
    : [POLICY_BASE_VARIABLE, "base"];
  const commit = named(variable);
  if (cached?.root === root && cached.commit === commit && cached.path === path)
    return cached.snapshot;
  const result = readSnapshotAt(
    commit,
    variable,
    branch,
    process.env,
    root,
    true,
    path,
  );
  if (result.from !== "base")
    throw new JigError(
      "config-invalid",
      `drive policy cannot read the ${branch} branch's configuration: ${result.from === "unreadable" ? result.reason : "no snapshot is available"}`,
    );
  const absence = result.absent === true ? absenceReason(root, path) : null;
  if (absence !== null)
    throw new JigError(
      "config-invalid",
      `the ${branch} branch has no configuration to judge by: ${absence}. Commit it to that branch, or let JIG_OVERLAY name a file outside the repository`,
    );
  const snapshot = {
    values: result.values,
    source: `${path} at ${commit.slice(0, 12)} (${branch} branch)`,
  };
  cached = { root, commit, path, snapshot };
  return snapshot;
}

/**
 * The configuration that judges a drive's pull request, with the usual user,
 * repository and environment precedence; `null` for a session outside a drive.
 */
export function driveJudgmentConfig(
  root = consumerRoot(),
): LayeredConfig | null {
  if (named("DRIVE_PR_TARGET") === "") return null;
  const path = repositoryFile(root);
  if (path !== null)
    return layeredConfig(root, process.env, repositoryPolicy(root, path));
  const config = layeredConfig(root);
  if (!config.hasRepository)
    throw new JigError(
      "config-invalid",
      `JIG_OVERLAY names ${process.env.JIG_OVERLAY}, which does not exist, so nothing says how to judge the pull request`,
    );
  return config;
}

/**
 * The repository's edited fields, reported without config values or host
 * overrides. The growth settings only ever come from `.config/jig.yaml`.
 */
export function changedDriveJudgmentFields(root = consumerRoot()): string[] {
  const path = repositoryFile(root);
  if (named("DRIVE_PR_TARGET") === "" || path === null) return [];
  const snapshot = repositoryPolicy(root, path);
  const checkout =
    layeredConfig(root).layers.find((layer) => layer.name === "repository")
      ?.values ?? {};
  return [
    ...DRIVE_JUDGMENT_FIELDS,
    ...(path === OVERLAY_RELPATH ? GROWTH_FIELDS : []),
  ].filter(
    (field) =>
      !Bun.deepEquals(
        valueAt(snapshot.values, field),
        valueAt(checkout, field),
        true,
      ),
  );
}
