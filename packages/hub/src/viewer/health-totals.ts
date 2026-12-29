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
import {
  type BoundRepository,
  repositoryScope,
} from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { FeedPosition } from "../storage/feed.ts";
import type {
  MeasuredGroup,
  MeasuredValue,
  MedianValue,
  RecoveredHubStorage,
} from "../storage/index.ts";
import { dayOf } from "../storage/measurement/periods.ts";
import { sliceWorkRead } from "../storage/work-read-rows.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface HealthTotalsOptions {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "readViewer" | "workLeftSince" | "feedPurgeChanged"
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
      const stop = new AbortController();
      const signal = AbortSignal.any([request.signal, stop.signal]);
      const { access } = sessionOf(request);
      await checkAuthority(hub, signal);
      viewerValue(viewers.verifyAccess(access));
      const {
        id: replyTo,
        payload: { days },
      } = request.message as HealthTotalsRequest;
      const reader = totalsReader(access, repositories);
      const scope = repositoryScope(reader.repositories);
      const read = reader.repositories.map(({ repositoryId }) => repositoryId);
      let nowMs = 0;
      const checkAccess = async (position: FeedPosition) => {
        try {
          await checkAuthority(hub, signal);
          viewerValue(viewers.verifyAccess(access));
          if (
            hub.workLeftSince(position.serial, scope) ||
            hub.feedPurgeChanged(position, read)
          )
            throw new RequestRefusal("hub-busy");
        } catch (error) {
          if (error instanceof RequestRefusal) stop.abort(error);
          throw error;
        }
      };
      const { position, answer } = await hub.readViewer(
        () => (nowMs = now()),
        async (storage, turn) => {
          const position = storage.feedPosition(nowMs, read);
          return {
            position,
            answer: await sliceWorkRead(
              storage.healthTotals(reader, {
                days,
                lastDayMs: dayOf(nowMs),
                median: request.cycleMedian === true,
              }),
              async () => {
                await turn(true);
                await checkAccess(position);
              },
            ),
          };
        },
        signal,
      );
      await checkAccess(position);
      if (!answer.ok) throw new RequestRefusal(answer.code);
      const { covers, keptFromMs, firstMergeSeenAtMs, median } = answer;
      const series: HealthDayTotals[] = answer.series.map((d) => ({
        dayStartMs: d.dayStartMs,
        merges: combined(d.merges),
        cycleTimeMs: combined(d.cycleTimeMs),
        agentDurationMs: combined(d.agentDurationMs),
      }));

      return {
        status: 200,
        message: {
          kind: "health.totals",
          v: 1,
          id: crypto.randomUUID(),
          replyTo,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: nowMs,
            days,
            covers,
            keptFromMs,
            firstMergeSeenAtMs,
            series,
            ...(median ? { cycleMedian: wireMedian(median) } : {}),
          },
        },
      };
    },
  };
}
