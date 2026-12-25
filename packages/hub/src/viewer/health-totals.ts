// Scope: the viewer read for 7-day and 14-day Health daily totals
// (`health.totals`). Reads directly from the Hub's measurement store under the
// viewer's current grant, preserving measured, absent, withheld, and withdrawn
// states so no day without evidence is ever turned into zero.
import type {
  HealthDayTotals,
  HealthMeasuredValue,
  HealthMedianValue,
  HealthTotalsRequest,
} from "@jig/protocol/health-totals";
import { totalsReader } from "../adapters/viewer/measurement-reader.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type {
  MeasuredGroup,
  MeasuredValue,
  MedianValue,
  RecoveredHubStorage,
} from "../storage/index.ts";
import { DAY_MS, dayOf } from "../storage/measurement/periods.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface HealthTotalsOptions {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "measurementTotals" | "cycleTimes" | "firstMergeSeen"
  >;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

type Untold = Exclude<MeasuredValue, { readonly kind: "measured" }>;

function wireValue(value: MeasuredValue): HealthMeasuredValue {
  return value.kind === "measured"
    ? {
        kind: "measured",
        total: value.total,
        count: value.count,
        missing: value.missing,
      }
    : wireUntold(value);
}

const wireMedian = (value: MedianValue): HealthMedianValue =>
  value.kind === "measured" ? value : wireUntold(value);

function wireUntold(
  value: Untold,
): Exclude<HealthMeasuredValue, { readonly kind: "measured" }> {
  switch (value.kind) {
    case "absent":
      return { kind: "absent", missing: value.missing };
    case "withheld":
      return { kind: "withheld" };
    case "withdrawn":
      return { kind: "withdrawn", atMs: value.atMs };
  }
}

function combined(groups: readonly MeasuredGroup[]): HealthMeasuredValue {
  const [sole] = groups;
  if (groups.length === 1 && sole) return wireValue(sole.value);
  let total = 0;
  let count = 0;
  let missing = 0;
  let withdrawnAtMs: number | undefined;
  for (const { value } of groups) {
    if (value.kind === "withheld") return { kind: "withheld" };
    if (value.kind === "withdrawn") {
      withdrawnAtMs = Math.max(withdrawnAtMs ?? 0, value.atMs);
      continue;
    }
    if (value.kind === "absent") missing += value.missing;
    else {
      total += value.total;
      count += value.count;
      missing += value.missing;
    }
  }
  if (withdrawnAtMs !== undefined)
    return { kind: "withdrawn", atMs: withdrawnAtMs };
  if (!Number.isSafeInteger(total)) return { kind: "withheld" };
  return count === 0
    ? { kind: "absent", missing }
    : { kind: "measured", total, count, missing };
}

export function healthTotalsHandler({
  hub,
  viewers,
  repositories,
  now,
}: HealthTotalsOptions): Readonly<Record<"health.totals", HubHandler>> {
  return {
    async "health.totals"(request) {
      const { access } = sessionOf(request);
      const message = request.message as HealthTotalsRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const nowMs = now();
      const reader = totalsReader(access, repositories);
      const { days } = message.payload;
      const today = dayOf(nowMs);
      const readMeasure = (
        startMs: number,
        measure: "merges" | "attempt-duration-ms",
      ) => {
        const answer = hub.measurementTotals(reader, {
          resolution: "day",
          startMs,
          measure,
        });
        if (!answer.ok) throw new RequestRefusal(answer.code);
        return answer;
      };

      const cycles = hub.cycleTimes(reader, {
        days,
        lastDayMs: today,
        median: request.cycleMedian === true,
      });
      if (!cycles.ok) throw new RequestRefusal(cycles.code);

      const series: HealthDayTotals[] = [];
      let covers: readonly string[] = [];
      let keptFromMs = 0;
      for (let offset = days - 1; offset >= 0; offset -= 1) {
        const dayStartMs = today - offset * DAY_MS;
        const merges = readMeasure(dayStartMs, "merges");
        const duration = readMeasure(dayStartMs, "attempt-duration-ms");
        covers = merges.covers;
        keptFromMs = merges.keptFromMs;
        series.push({
          dayStartMs,
          merges: combined(merges.groups),
          cycleTimeMs: combined(cycles.series[days - 1 - offset] ?? []),
          agentDurationMs: combined(duration.groups),
        });
      }

      const firstMerge = hub.firstMergeSeen(reader);
      if (!firstMerge.ok) throw new RequestRefusal(firstMerge.code);

      return {
        status: 200,
        message: {
          kind: "health.totals",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: nowMs,
            days,
            covers,
            keptFromMs,
            firstMergeSeenAtMs: firstMerge.atMs,
            series,
            ...(cycles.median
              ? { cycleMedian: wireMedian(cycles.median) }
              : {}),
          },
        },
      };
    },
  };
}
