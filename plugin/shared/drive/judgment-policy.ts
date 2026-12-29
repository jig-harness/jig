import { POLICY_BASE_VARIABLE, readSnapshotAt } from "../autonomy.ts";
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

/** The immutable repository layer, or null for a session outside a drive. */
function driveRepositoryPolicy(root: string): RepositoryConfigSnapshot | null {
  if (!process.env.DRIVE_PR_TARGET?.trim()) return null;
  const commit = (process.env[POLICY_BASE_VARIABLE] ?? "").trim();
  if (cached?.root === root && cached.commit === commit) return cached.snapshot;
  const result = readSnapshotAt(
    commit,
    POLICY_BASE_VARIABLE,
    "base",
    process.env,
    root,
  );
  if (result.from !== "base")
    throw new JigError(
      "config-invalid",
      `drive policy cannot read the base configuration: ${result.from === "unreadable" ? result.reason : "no base-branch snapshot is available"}`,
    );
  const snapshot = {
    values: result.values,
    source: `${OVERLAY_RELPATH} at ${commit.slice(0, 12)} (drive policy base)`,
  };
  cached = { root, commit, snapshot };
  return snapshot;
}

/** Apply the usual user, repository and environment precedence to the base. */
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
