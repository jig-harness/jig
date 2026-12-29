import { resolve } from "node:path";
import {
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
  return path === null
    ? layeredConfig(root)
    : layeredConfig(root, process.env, repositoryPolicy(root, path));
}

/** The repository's edited fields, reported without config values or host overrides. */
export function changedDriveJudgmentFields(root = consumerRoot()): string[] {
  const path = repositoryFile(root);
  if (named("DRIVE_PR_TARGET") === "" || path === null) return [];
  const snapshot = repositoryPolicy(root, path);
  const checkout =
    layeredConfig(root).layers.find((layer) => layer.name === "repository")
      ?.values ?? {};
  return [...DRIVE_JUDGMENT_FIELDS].filter(
    (field) =>
      !Bun.deepEquals(
        valueAt(snapshot.values, field),
        valueAt(checkout, field),
        true,
      ),
  );
}
