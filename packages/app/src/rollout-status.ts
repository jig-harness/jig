// Scope: read-only redacted rolling-upgrade status card for Fleet Health.
// Renders only the installations and derived totals already authorized and
// redacted by the Hub for the caller's grant; never derives hidden totals.
import type {
  RedactedInstallationStatus,
  RedactedRolloutStatus,
} from "@jig/protocol/rolling-upgrade-viewer";
import { h, words } from "./dom.ts";
import { age, duration, reported } from "./health-model.ts";
import { type Fact, facts } from "./host-card.ts";

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return "None";
  const prefix = digest.startsWith("sha256:") ? "sha256:" : "";
  const raw = prefix ? digest.slice(7) : digest;
  return raw.length > 12 ? `${prefix}${raw.slice(0, 12)}…` : digest;
}

const stateTone: Record<RedactedRolloutStatus["state"], string> = {
  idle: "ready",
  active: "checking",
  paused: "checking",
  halted: "blocked",
  "outage-scheduled": "blocked",
  blocked: "blocked",
};

const installTone: Record<RedactedInstallationStatus["status"], string> = {
  active: "ready",
  draining: "checking",
  unreachable: "blocked",
  fenced: "blocked",
  revoked: "blocked",
  "absent-optional": "",
};

const packageSetTone: Record<
  RedactedInstallationStatus["packageSetStatus"],
  string
> = {
  current: "ready",
  "mixed-allowed": "checking",
  mismatch: "blocked",
  revoked: "blocked",
  unknown: "",
};

function digestSummary(digests: Readonly<Record<string, string>>): string {
  const entries = Object.entries(digests);
  if (entries.length === 0) return "Not reported";
  return entries
    .map(([component, digest]) => `${component}=${shortDigest(digest)}`)
    .join(", ");
}

function approvalText(status: RedactedRolloutStatus): string {
  const { approval } = status;
  if (approval.status === "none") return "No active approval";
  const parts = [words(approval.status)];
  if (approval.preauthorized) parts.push("preauthorized");
  if (approval.approvedBy) parts.push(`by ${approval.approvedBy}`);
  if (approval.maxUnavailableHosts !== undefined) {
    parts.push(`max unavailable ${reported(approval.maxUnavailableHosts)}`);
  }
  return parts.join(" · ");
}

function installationRow(
  item: RedactedInstallationStatus,
  now: number,
): HTMLLIElement {
  const title = item.label
    ? `${item.label} (${item.installationId})`
    : item.installationId;
  const rows: Fact[] = [
    ["Role", `${words(item.role)} · ${item.platform}`],
    ["Current digests", digestSummary(item.currentDigests), "mono"],
    ["Target digests", digestSummary(item.targetDigests), "mono"],
    [
      "Jobs",
      `${reported(item.drainingJobs)} draining · ${reported(item.outstandingJobs)} outstanding`,
    ],
    [
      "Revocation check",
      item.revocationFresh ? "Fresh" : "Stale (managed auth expired)",
      item.revocationFresh ? "" : "checking-text",
    ],
  ];
  if (item.currentStep !== undefined && item.currentStep !== null) {
    rows.push(["Step", item.currentStep]);
  }
  if (item.updateAgeMs !== undefined) {
    rows.push(["Update age", duration(item.updateAgeMs)]);
  }
  if (item.lastContactAtMs !== undefined) {
    rows.push(["Last contact", `${age(item.lastContactAtMs, now)} ago`]);
  }
  if (
    item.absentOptionalComponents &&
    item.absentOptionalComponents.length > 0
  ) {
    rows.push(["Absent optional", item.absentOptionalComponents.join(", ")]);
  }
  if (item.owner) {
    rows.push(["Owner", item.owner]);
  }
  rows.push(["Safe next action", item.safeNextAction]);
  return h(
    "li",
    "rollout-installation",
    h(
      "div",
      "host-heading",
      h("h4", "", title),
      h(
        "div",
        "badges",
        h("span", `tag ${installTone[item.status]}`, words(item.status)),
        h(
          "span",
          `tag ${packageSetTone[item.packageSetStatus]}`,
          words(item.packageSetStatus),
        ),
      ),
    ),
    facts(...rows),
  );
}

/** Renders the redacted read-only rollout status section for Fleet Health. */
export function rolloutStatusCard(
  status: RedactedRolloutStatus,
  now: number,
  problem?: string,
): HTMLElement[] {
  const transitionSummary = status.activeTransitionId
    ? `${status.activeTransitionId} (${status.currentStep ?? "baseline"} → ${status.targetStep ?? "complete"})`
    : "None";
  const summaryFacts: Fact[] = [
    ["Rollout state", words(status.state)],
    ["Active transition", transitionSummary],
    ["Current manifest", shortDigest(status.currentManifestDigest), "mono"],
    ["Target manifest", shortDigest(status.targetManifestDigest), "mono"],
    [
      "Remaining overlap",
      status.remainingOverlapMs != null
        ? duration(status.remainingOverlapMs)
        : "None",
    ],
    ["Approval", approvalText(status)],
    ["Draining jobs", reported(status.drainingJobs)],
    [
      "Unavailable capacity",
      reported(status.unavailableCapacity),
      status.unavailableCapacity > 0 ? "checking-text" : "",
    ],
    [
      "Upgraded installations",
      `${reported(status.upgradedInstallations)} / ${reported(status.visibleInstallations)}`,
    ],
    [
      "Viewer exchange versions",
      `Supported: ${status.supportedViewerExchangeVersions.join(", ")}${
        status.withdrawnViewerExchangeVersions.length > 0
          ? ` · Withdrawn: ${status.withdrawnViewerExchangeVersions.join(", ")}`
          : ""
      }`,
    ],
    ["Owner", status.owner ?? "Unassigned"],
    ["Safe next action", status.safeNextAction],
  ];

  const blocks: (Node | false)[] = [
    h(
      "div",
      "health-heading",
      h("h2", "", "Package rollout"),
      h(
        "div",
        "badges",
        h("span", `tag ${stateTone[status.state]}`, words(status.state)),
        h("span", "eyebrow", `Gen ${reported(status.rolloutGeneration)}`),
      ),
    ),
    problem ? h("p", "checking-text", problem) : false,
    status.pauseReason
      ? h("p", "checking-text", `Paused: ${status.pauseReason}`)
      : false,
    status.failedProbe
      ? h(
          "p",
          "bad",
          `Failed ${status.failedProbe.probeKind} probe: ${duration(status.failedProbe.measuredDurationMs)} (budget ${duration(status.failedProbe.budgetMs)}, ${status.failedProbe.bracketed ? "bracketed" : "unbracketed"}) — ${status.failedProbe.reason}`,
        )
      : false,
    facts(...summaryFacts),
    status.installations.length > 0
      ? h(
          "ul",
          "rollout-installations",
          ...status.installations.map((item) => installationRow(item, now)),
        )
      : h("p", "muted", "No installations visible in your scope."),
  ];
  return [h("section", "health-card rollout-card", ...blocks)];
}
