/**
 * The names of the metrics the hub emits, declared with their source in
 * `plugin/hub/telemetry/metrics-registry.yaml`
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 * A test runs the core and fails on a declared metric no run emitted, and
 * the gates fail a declared metric with no source.
 */
export const METRIC = {
  webhookReceived: "hub_webhook_received",
  webhookVerified: "hub_webhook_verified",
  webhookDeliveries: "hub_webhook_deliveries",
  webhookAckMs: "hub_webhook_ack_ms",
  webhookApplyLagMs: "hub_webhook_apply_lag_ms",
  webhookCoalesced: "hub_webhook_coalesced",
  webhookHeldBodyBytes: "hub_webhook_held_body_bytes",
  webhookRedriven: "hub_webhook_redriven",
  webhookRedrivePending: "hub_webhook_redrive_pending",
  worldChecks: "hub_world_checks",
  worldDrift: "hub_world_drift",
  worldWalkMs: "hub_world_walk_ms",
  readTargets: "hub_read_targets",
  changesHeld: "hub_changes_held",
  changesWakeups: "hub_changes_wakeups",
  changesWakeMs: "hub_changes_wake_ms",
  changesCursorExpired: "hub_changes_cursor_expired",
  changesPollsSaved: "hub_changes_polls_saved",
  changeToHostMs: "hub_change_to_host_ms",
  hostCallMs: "hub_host_call_ms",
  hostCallFailures: "hub_host_call_failures",
  hostReportAgeMs: "hub_host_report_age_ms",
  claimGrants: "hub_claim_grants",
  claimRenewals: "hub_claim_renewals",
  claimReplays: "hub_claim_replays",
  ownerLeases: "hub_owner_leases",
  ownerControls: "hub_owner_controls",
  defects: "hub_defects",
  jobRuns: "hub_job_runs",
  jobRunMs: "hub_job_run_ms",
  quotaSpent: "hub_quota_spent",
  budgetRemainingShare: "hub_budget_remaining_share",
  sinkExports: "hub_sink_exports",
  telemetryDropped: "hub_telemetry_dropped",
} as const;

/** The world view's passes over its targets, as `hub_world_checks` labels them. */
export type CheckPass = "sweep" | "revalidate" | "marked";

/** How a host's `read` answered one target, as `hub_read_targets` labels it. */
export type ReadServed = "copy" | "through" | "stale";
