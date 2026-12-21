// Scope: the viewer read of the declared priorities (`priorities.status`). The
// shares count over every repository that the Hub serves, and the records may
// name others, so only a viewer of the whole fleet whose grant covers all of
// them gets an answer. To anyone else, and without a source of issues, the Hub
// answers as one that never heard of it.
import {
  MAX_PRIORITY_LIST,
  MAX_PRIORITY_PROBLEMS,
  MAX_PRIORITY_TEXT,
  type PrioritiesStatusRequest,
} from "@jig/protocol/priorities-status";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { PrioritiesOverview } from "../program/priorities-overview.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface PrioritiesStatusOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly overview: (() => PrioritiesOverview) | undefined;
  readonly now: () => number;
}

const short = (text: string) => text.slice(0, MAX_PRIORITY_TEXT);
const percent = (share: number) => Math.round(share * 100);

const OMITTED =
  "the dashboard leaves out some records, objectives or repositories; the priorities command shows them all";

function statusOf(overview: PrioritiesOverview) {
  const { individual, records, lanes, holds, problems, ...counts } = overview;
  let omitted = false;
  const bounded = <T>(list: readonly T[]) => {
    omitted ||= list.length > MAX_PRIORITY_LIST;
    return list.slice(0, MAX_PRIORITY_LIST);
  };
  const shown = bounded(records).map(({ objectives, scope, ...record }) => ({
    ...record,
    scope: short(scope),
    repositories: bounded(record.repositories),
    objectives: bounded(objectives).map(({ name, share, ...objective }) => ({
      ...objective,
      name: short(name),
      sharePercent: percent(share),
    })),
  }));
  return {
    ...counts,
    individualRevision: individual?.revision ?? null,
    records: shown,
    lanes: lanes.map(({ share, ...lane }) => ({
      ...lane,
      sharePercent: percent(share),
    })),
    holds: bounded(holds).map(({ repository, held }) => ({
      repository: short(repository),
      held: held.map(short),
    })),
    problems: [...(omitted ? [OMITTED] : []), ...problems]
      .slice(0, MAX_PRIORITY_PROBLEMS)
      .map(short),
  };
}

export function prioritiesStatusHandler({
  hub,
  viewers,
  repositories,
  overview,
  now,
}: PrioritiesStatusOptions): Readonly<Record<"priorities.status", HubHandler>> {
  return {
    async "priorities.status"(request) {
      const { access } = sessionOf(request);
      const message = request.message as PrioritiesStatusRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const granted = new Set(access.repositories.map((r) => r.toLowerCase()));
      const seesAll =
        access.fleetScope === "all" &&
        repositories.every(({ repoId }) => granted.has(repoId.toLowerCase()));
      if (!overview || !seesAll) throw new RequestRefusal("not-found");
      return {
        status: 200,
        message: {
          kind: "priorities.status",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: now(),
            ...statusOf(overview()),
          },
        },
      };
    },
  };
}
