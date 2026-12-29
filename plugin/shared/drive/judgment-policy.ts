import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "../autonomy.ts";
import {
  type LayeredConfig,
  type RepositoryConfigSnapshot,
  valueAt,
} from "../config-layers.ts";
import { consumerRoot, layeredConfig, OVERLAY_RELPATH } from "../consumer.ts";
import { JigError } from "../errors.ts";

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
  "pull_requests.mark_ready",
  "review.severity_formats",
  "ci.required_checks",
  "ci.hold_label",
  "drive.max_total_rounds",
  "drive.max_wall_clock_hours",
  "gates.command",
  "drive.validation_plan_command",
  "drive.change_areas_catalog",
]);

let cached:
  | { root: string; commit: string; snapshot: RepositoryConfigSnapshot }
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

/** The immutable repository layer, or null for a session outside a drive. */
function driveRepositoryPolicy(root: string): RepositoryConfigSnapshot | null {
  if (named("DRIVE_PR_TARGET") === "") return null;
  const [variable, branch] = drivesStackedLayer()
    ? [POLICY_BOUND_VARIABLE, "integration"]
    : [POLICY_BASE_VARIABLE, "base"];
  const commit = named(variable);
  if (cached?.root === root && cached.commit === commit) return cached.snapshot;
  const result = readSnapshotAt(commit, variable, branch, process.env, root);
  if (result.from !== "base")
    throw new JigError(
      "config-invalid",
      `drive policy cannot read the ${branch} branch's configuration: ${result.from === "unreadable" ? result.reason : "no snapshot is available"}`,
    );
  const snapshot = {
    values: result.values,
    source: `${OVERLAY_RELPATH} at ${commit.slice(0, 12)} (${branch} branch)`,
  };
  cached = { root, commit, snapshot };
  return snapshot;
}

/** The usual user, repository and environment precedence over that layer. */
export function driveJudgmentConfig(
  root = consumerRoot(),
): LayeredConfig | null {
  const snapshot = driveRepositoryPolicy(root);
  return snapshot === null ? null : layeredConfig(root, process.env, snapshot);
}

/** The repository's edited fields, reported without config values or host overrides. */
export function changedDriveJudgmentFields(root = consumerRoot()): string[] {
  const snapshot = driveRepositoryPolicy(root);
  if (snapshot === null) return [];
  const checkout =
    layeredConfig(root, { ...process.env, JIG_OVERLAY: undefined }).layers.find(
      (layer) => layer.name === "repository",
    )?.values ?? {};
  return [...DRIVE_JUDGMENT_FIELDS].filter(
    (field) =>
      !Bun.deepEquals(
        valueAt(snapshot.values, field),
        valueAt(checkout, field),
        true,
      ),
  );
}
