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

export function tokenRenewalAlerts(health: ViewerHealthSummary): string[] {
  const alarmed = (health.tokenRenewals ?? []).filter(
    ({ state }) => state !== "ok",
  );
  return alarmed.map(
    ({ owner, reason }) =>
      `GitHub token renewal needs attention for ${owner}${reason ? `: ${reason}` : "."}`,
  );
}

export function tokenRenewalFacts(health: ViewerHealthSummary): HTMLElement[] {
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
      h(
        "p",
        "muted",
        alarmed
          ? `${reported(alarmed)} ${alarmed === 1 ? "owner needs" : "owners need"} attention`
          : "All configured GitHub owners are renewed.",
      ),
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
