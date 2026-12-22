// Scope: per-owner GitHub token renewal card for Relay's Health page.
// Renders non-secret status, token end time, last check time, and failure reason.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { reported } from "./health-model.ts";
import { icon } from "./icons.ts";
import { utcText } from "./wall-time.ts";

type Entry = NonNullable<ViewerHealthSummary["tokenRenewals"]>[number];

const LABELS: Record<Entry["state"], string> = {
  ok: "Healthy",
  failed: "Renewal failed",
  stale: "Timer silent",
  expired: "Expired",
};

export function tokenRenewalAlerts(
  health: ViewerHealthSummary,
  live: boolean,
): string[] {
  const alarmed = (health.tokenRenewals ?? []).filter(
    ({ state }) => state !== "ok",
  );
  return alarmed.map(
    ({ owner, reason }) =>
      `${live ? "GitHub token renewal needs" : "At the last report GitHub token renewal needed"} attention for ${owner}${reason ? `: ${reason}` : "."}`,
  );
}

function summary(alarmed: number, live: boolean): string {
  const owners = `${reported(alarmed)} ${alarmed === 1 ? "owner" : "owners"}`;
  if (!live)
    return alarmed
      ? `${owners} needed attention at the last report`
      : "All configured GitHub owners were renewed at the last report.";
  return alarmed
    ? `${owners} ${alarmed === 1 ? "needs" : "need"} attention`
    : "All configured GitHub owners are renewed.";
}

export function tokenRenewalFacts(
  health: ViewerHealthSummary,
  live: boolean,
): HTMLElement[] {
  const renewals = health.tokenRenewals;
  if (!renewals?.length) return [];
  const alarmed = renewals.filter(({ state }) => state !== "ok").length;
  return [
    h(
      "section",
      "health-card health-fact",
      h(
        "h3",
        "",
        icon(alarmed ? "warning" : "clock", 17),
        "GitHub token renewal",
      ),
      h("p", "muted", summary(alarmed, live)),
      h(
        "strong",
        `health-figure${alarmed ? " checking-text" : ""}`,
        reported(alarmed),
      ),
      h(
        "ul",
        "health-list",
        ...renewals.map(({ owner, state, checkedAtMs, endsAtMs, reason }) =>
          h(
            "li",
            "",
            h("span", "mono", owner),
            ` · ${LABELS[state]}`,
            h(
              "p",
              state === "ok" ? "muted" : "checking-text",
              ...(endsAtMs === null
                ? ["Token end unknown"]
                : ["Token ends ", h("time", "", utcText(endsAtMs))]),
              ...(checkedAtMs === null
                ? []
                : [" · Checked ", h("time", "", utcText(checkedAtMs))]),
            ),
            reason ? h("p", "checking-text", reason) : false,
          ),
        ),
      ),
    ),
  ];
}
