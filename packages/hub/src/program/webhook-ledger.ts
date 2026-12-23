// Scope: what the webhook listener refused or passed over, for the operator.
// Each refusal is logged with its sender, the kind its event header names and
// the check it failed, never its contents; the last hour of them is kept for
// Health. Deliveries of kinds the Hub does not use are answered 2xx and
// counted the same way.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import { WEBHOOK_CHECKS } from "../server/refusal.ts";
import type { WebhookRefusal, WebhookSource } from "../server/types.ts";
import type { SourceHealth } from "./source-health.ts";

const HOUR_MS = 3_600_000;
/** Refusals one hour keeps at most; a flood beyond it keeps the newest. */
const MAX_KEPT = 10_000;
/** Rows Health shows, the largest groups first. */
const MAX_HEALTH_ROWS = 32;

/** What the two log events may carry: closed codes and short identifiers. */
export const WEBHOOK_LOG_EVENTS = {
  "hub.webhook.refused": {
    code: "identifier",
    status: "finite",
    source: { codes: ["github", "linear", "unknown"] },
    event: "identifier",
    check: { codes: WEBHOOK_CHECKS },
    count: "finite",
  },
  "hub.webhook.ignored": {
    source: { codes: ["github", "linear"] },
    event: "identifier",
    count: "finite",
  },
} as const satisfies LogEventRegistry;

export type WebhookRefusalRow = NonNullable<
  ViewerHealthSummary["webhookRefusals"]
>[number];

export interface WebhookLedger {
  refused(refusal: WebhookRefusal): void;
  ignored(source: WebhookSource, event: string): void;
  /** The refusals of the last hour, grouped by sender, kind and check. */
  lastHour(): WebhookRefusalRow[];
}

export function createWebhookLedger(options: {
  readonly nowMs: () => number;
  readonly log: (input: LogInput) => void;
}): WebhookLedger {
  const kept: { readonly atMs: number; readonly refusal: WebhookRefusal }[] =
    [];
  let refusals = 0;
  let ignored = 0;
  const trim = (nowMs: number) => {
    let drop = 0;
    while (drop < kept.length && (kept[drop]?.atMs ?? 0) <= nowMs - HOUR_MS)
      drop += 1;
    drop = Math.max(drop, kept.length - MAX_KEPT);
    if (drop > 0) kept.splice(0, drop);
  };
  return {
    refused(refusal) {
      const nowMs = options.nowMs();
      kept.push({ atMs: nowMs, refusal });
      trim(nowMs);
      options.log({
        level: "warn",
        event: "hub.webhook.refused",
        fields: { ...refusal, count: ++refusals },
      });
    },
    ignored(source, event) {
      options.log({
        level: "info",
        event: "hub.webhook.ignored",
        fields: { source, event, count: ++ignored },
      });
    },
    lastHour() {
      trim(options.nowMs());
      const rows = new Map<string, WebhookRefusalRow>();
      for (const { atMs, refusal } of kept) {
        const { source, event, check, code, status } = refusal;
        const key = JSON.stringify([source, event, check, code]);
        const row = rows.get(key);
        rows.set(key, {
          source,
          event,
          check,
          code,
          status,
          count: (row?.count ?? 0) + 1,
          lastAtMs: atMs,
        });
      }
      return [...rows.values()]
        .sort((a, b) => b.count - a.count || b.lastAtMs - a.lastAtMs)
        .slice(0, MAX_HEALTH_ROWS);
    },
  };
}

type HealthOf = (repositoryIds: readonly string[]) => SourceHealth;

/** Add the last hour's refusals to what Health says of the sources, for a
 * viewer who sees every repository this Hub serves. A refusal names no
 * repository, so a narrower viewer never sees one. */
export function withWebhookRefusals(
  health: HealthOf | undefined,
  repositories: readonly Pick<BoundRepository, "repoId">[],
  ledger: Pick<WebhookLedger, "lastHour">,
):
  | ((
      repositoryIds: readonly string[],
    ) => SourceHealth & Pick<ViewerHealthSummary, "webhookRefusals">)
  | undefined {
  if (!health) return undefined;
  return (repositoryIds) => {
    const summary = health(repositoryIds);
    if (!repositories.every(({ repoId }) => repositoryIds.includes(repoId)))
      return summary;
    const webhookRefusals = ledger.lastHour();
    return webhookRefusals.length ? { ...summary, webhookRefusals } : summary;
  };
}
