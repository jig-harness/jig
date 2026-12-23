// Scope: what the webhook listener refused or passed over, for the operator.
// Each refusal is logged with its sender, the kind its event header names and
// the check it failed, never its contents; the last hour of them is kept for
// Health. Deliveries of kinds the Hub does not use are answered 2xx and
// counted in their own log line.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import { WEBHOOK_CHECKS } from "../server/refusal.ts";
import type { WebhookRefusal, WebhookSource } from "../server/types.ts";
import type { SourceHealth } from "./source-health.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Groups Health shows, the largest first; the total counts every group. */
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

export type WebhookRefusals = NonNullable<
  ViewerHealthSummary["webhookRefusals"]
>;

export interface WebhookLedger {
  refused(refusal: WebhookRefusal): void;
  ignored(source: WebhookSource, event: string): void;
  /** The refusals of the last hour: their exact total and the largest groups
   * by sender, kind and check. Undefined when there were none. */
  lastHour(): WebhookRefusals | undefined;
}

interface Group {
  readonly refusal: WebhookRefusal;
  /** Refusals by the minute they came in. */
  readonly minutes: Map<number, number>;
  lastAtMs: number;
}

/** Counts by group and minute: the sender, kind and check come from closed
 * sets, so the groups are few, and each keeps at most the minutes of one
 * hour, whether or not anyone reads Health. */
export function createWebhookLedger(options: {
  readonly nowMs: () => number;
  readonly log: (input: LogInput) => void;
}): WebhookLedger {
  const groups = new Map<string, Group>();
  let refusals = 0;
  let ignored = 0;
  let sweptMinute = Number.NEGATIVE_INFINITY;
  /** A minute counts while any of it lies within the last hour, so no refusal
   * of the hour is dropped; the hour so reaches up to a minute further back. */
  const firstKept = (nowMs: number) =>
    Math.floor((nowMs - HOUR_MS) / MINUTE_MS);
  /** Drop a group's minutes before the hour and return what remains. */
  const prune = (group: Group, nowMs: number) => {
    const first = firstKept(nowMs);
    let count = 0;
    for (const [minute, n] of group.minutes)
      if (minute < first) group.minutes.delete(minute);
      else count += n;
    return count;
  };
  /** The groups' counts within the last hour, the expired ones dropped. */
  const counted = (nowMs: number) => {
    const rows: WebhookRefusals["groups"][number][] = [];
    for (const [key, group] of groups) {
      const count = prune(group, nowMs);
      if (count === 0) groups.delete(key);
      else rows.push({ ...group.refusal, count, lastAtMs: group.lastAtMs });
    }
    return rows;
  };
  return {
    refused(refusal) {
      const nowMs = options.nowMs();
      const { source, event, check, code, status } = refusal;
      const key = JSON.stringify([source, event, check, code, status]);
      const group = groups.get(key) ?? {
        refusal: { source, event, check, code, status },
        minutes: new Map<number, number>(),
        lastAtMs: nowMs,
      };
      const minute = Math.floor(nowMs / MINUTE_MS);
      group.minutes.set(minute, (group.minutes.get(minute) ?? 0) + 1);
      group.lastAtMs = nowMs;
      groups.set(key, group);
      // Memory stays bounded whether or not anyone reads Health.
      if (minute > sweptMinute) {
        sweptMinute = minute;
        counted(nowMs);
      }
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
      const rows = counted(options.nowMs());
      const total = rows.reduce((sum, { count }) => sum + count, 0);
      if (total === 0) return undefined;
      const shown = rows
        .sort((a, b) => b.count - a.count || b.lastAtMs - a.lastAtMs)
        .slice(0, MAX_HEALTH_ROWS);
      return { total, groups: shown };
    },
  };
}

type HealthOf = (repositoryIds: readonly string[]) => SourceHealth;

/** Add the last hour's refusals to what Health says of the sources, for a
 * viewer who sees every repository this Hub serves. A refusal names no
 * repository, so a narrower viewer never sees one. */
export function withWebhookRefusals(
  health: HealthOf | undefined,
  repositories: readonly Pick<BoundRepository, "repositoryId">[],
  ledger: Pick<WebhookLedger, "lastHour">,
):
  | ((
      repositoryIds: readonly string[],
    ) => SourceHealth & Pick<ViewerHealthSummary, "webhookRefusals">)
  | undefined {
  if (!health) return undefined;
  return (repositoryIds) => {
    const summary = health(repositoryIds);
    const seesAll = repositories.every(({ repositoryId }) =>
      repositoryIds.includes(repositoryId),
    );
    const webhookRefusals = seesAll ? ledger.lastHour() : undefined;
    return webhookRefusals ? { ...summary, webhookRefusals } : summary;
  };
}
