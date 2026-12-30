/**
 * Where the policy of a CI-repair delegation is read from.
 *
 * A CI repair is control-plane work: the pull request being repaired must
 * not select its own repair skill or its delegate's model, so inside a
 * driver (which names the base branch's commit in `$DRIVE_PR_POLICY_BASE`
 * for itself and every pass) the repository layer of that policy comes from
 * that commit — for a stacked pull request, from the integration branch's
 * commit (`$DRIVE_PR_POLICY_BOUND`), whose unreviewed layer only ever
 * narrows it — with the person- and run-owned layers (the user file and the
 * `JIG__` variables) still applied above the snapshot. A driver that could
 * not read its base fails closed: falling back to the checkout would let
 * the pull request choose its own repair routing precisely when the trusted
 * policy is unavailable. Outside a driver, a manual repair keeps the
 * ordinary working-tree configuration.
 */
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "./autonomy.ts";
import { mergeLayers } from "./config-layers.ts";
import { consumerRoot, layeredConfig } from "./consumer.ts";

/**
 * The marker the driver sets when its base-branch lookup failed, so the
 * policy fails closed instead of reading the checkout.
 */
/** Set to `1` by the driver when it could not resolve the base, whose commit is then empty. */
export const POLICY_UNREADABLE_VARIABLE = "DRIVE_PR_POLICY_BASE_UNREADABLE";

/** Where a CI-repair delegation's policy comes from. */
export type CiRepairPolicySource =
  | { from: "working-tree" }
  | { from: "trusted"; values: Record<string, unknown> }
  | {
      from: "unreadable";
      branch: "base" | "integration";
      reason: string;
    };

/**
 * The policy source for a CI-repair delegation in `env`'s session, reading
 * git in `root`: the trusted snapshot with the host layers over it inside a
 * driver, the working tree outside one, and never — where the driver
 * decides — the pull request's own checkout.
 */
export function ciRepairPolicySource(
  env: Record<string, string | undefined> = process.env,
  root: string = consumerRoot(process.cwd(), env),
): CiRepairPolicySource {
  const baseCommit = (env[POLICY_BASE_VARIABLE] ?? "").trim();
  if (baseCommit === "") {
    if (env[POLICY_UNREADABLE_VARIABLE] !== "1")
      return { from: "working-tree" };
    return {
      from: "unreadable",
      branch: "base",
      reason: "no base-branch snapshot is available",
    };
  }
  const boundCommit = (env[POLICY_BOUND_VARIABLE] ?? "").trim();
  const commit = boundCommit || baseCommit;
  const variable =
    boundCommit === "" ? POLICY_BASE_VARIABLE : POLICY_BOUND_VARIABLE;
  const branch = boundCommit === "" ? "base" : "integration";
  const snapshot = readSnapshotAt(commit, variable, branch, env, root, false);
  if (snapshot.from !== "base")
    return {
      from: "unreadable",
      branch,
      reason:
        snapshot.from === "unreadable"
          ? snapshot.reason
          : "no base-branch snapshot is available",
    };
  // A null repository text keeps the pull request's file and JIG_OVERLAY out:
  // only the person- and run-owned layers may override the trusted snapshot.
  const hostLayers = layeredConfig(root, env, null).values;
  return { from: "trusted", values: mergeLayers(snapshot.values, hostLayers) };
}
