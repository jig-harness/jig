// Scope: the viewer read for one pull request's review rounds (`work.rounds`),
// and the short series of them that each row of a page carries.
// Reads directly from the Hub's measurement store under the viewer's current
// grant, preserving measured (including zero), absent, withheld, and withdrawn
// states so unread rounds stay gaps and narrowed grants withhold at once.
import { dropped } from "../../../../plugin/shared/dropped.ts";
import { measurementReader } from "../adapters/viewer/measurement-reader.ts";
import { repositoriesWith } from "../core/viewer/access.ts";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { WorkRoundsRequest } from "@jig/protocol/work-rounds";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type {
  MeasurementReader,
  RecoveredHubStorage,
} from "../storage/index.ts";
import { isUnreadableRecord } from "../storage/past-damage.ts";
import { repoPartition } from "../storage/records.ts";
import { checkAuthority } from "./recovery-authority.ts";

export type SnapshotRoundRow = ViewerRowUpdate & {
  readonly roundsVisibility?: string;
};

export interface WorkRoundsOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "workRounds">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

/** The bound repositories that the grant names, for a measurement read. */
function readerOf(
  access: ViewerAccess,
  repositories: readonly BoundRepository[],
): MeasurementReader {
  return measurementReader(access, readable(access, repositories));
}

/** The bound repositories whose work the viewer may read. */
function readable(
  access: ViewerAccess,
  repositories: readonly BoundRepository[],
) {
  const allowed = new Set(
    repositoriesWith(access, "work.read").map((name) => name.toLowerCase()),
  );
  return repositories.filter(({ repoId }) => allowed.has(repoId.toLowerCase()));
}

/** The same rows with the review rounds of their pull requests, read once for
 * all of them. An issue tells of a pull request only where its row names it:
 * who may not see the host that opened one does not learn of it here. */
export function withReviewRounds(
  hub: Pick<RecoveredHubStorage, "rowRounds">,
  repositories: readonly BoundRepository[],
  access: ViewerAccess,
  rows: readonly ViewerRowUpdate[],
  forSnapshot = false,
): SnapshotRoundRow[] {
  const names = new Map(
    repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  const roundRepos = readable(access, repositories);
  const isRoundPull = (workId: string, repoId: string) => {
    const [, forge = "", id = ""] = workId.split(":");
    return roundRepos.some(
      (repo) =>
        repo.repositoryId === id &&
        repo.repoId === repoId &&
        (!repo.workPartition ||
          repo.workPartition === repoPartition(forge, id)),
    );
  };
  const found = hub.rowRounds(
    readerOf(access, repositories),
    rows
      .filter(({ workId, repoId, linkedPulls }) =>
        workId.startsWith("pull:")
          ? isRoundPull(workId, repoId)
          : Boolean(linkedPulls?.length),
      )
      .map(({ workId }) => workId),
  );
  return rows.map((row) => {
    const rounds = found.get(row.workId);
    if (!rounds) return row;
    const {
      repositoryId,
      prNumber,
      visibility,
      newComments,
      openComments,
      isPartial,
      ...facts
    } = rounds;
    const isNamed =
      row.workId.startsWith("pull:") ||
      row.linkedPulls?.some(
        (pull) =>
          pull.prNumber === prNumber && pull.repoId === names.get(repositoryId),
      );
    return isNamed
      ? {
          ...row,
          ...(forSnapshot ? { roundsVisibility: visibility } : {}),
          reviewRounds: {
            ...facts,
            newComments: [...newComments],
            openComments: [...openComments],
            ...(isPartial ? { partial: true } : {}),
          },
        }
      : row;
  });
}

/** The same for a list, in which one damaged record takes the rounds of no other
 * row: halves are read until it is alone, and a row without rounds is left. */
export function withReadableRounds(
  hub: Pick<RecoveredHubStorage, "rowRounds">,
  repositories: readonly BoundRepository[],
  access: ViewerAccess,
  rows: readonly ViewerRowUpdate[],
): SnapshotRoundRow[] {
  try {
    return withReviewRounds(hub, repositories, access, rows);
  } catch (error) {
    if (!isUnreadableRecord(error)) throw error;
    dropped(error, "the row it belongs to shows no rounds");
  }
  if (rows.length < 2) return [...rows];
  const half = Math.ceil(rows.length / 2);
  return [rows.slice(0, half), rows.slice(half)].flatMap((some) =>
    withReadableRounds(hub, repositories, access, some),
  );
}

/** Match the authorization of each copied series under the renewed grant. */
export function snapshotRoundsStillVisible(
  hub: Pick<RecoveredHubStorage, "rowRoundsVisibility">,
  repositories: readonly BoundRepository[],
  access: ViewerAccess,
  rows: readonly SnapshotRoundRow[],
): boolean {
  const measured = rows.filter(
    ({ reviewRounds }) => reviewRounds !== undefined,
  );
  if (measured.length === 0) return true;
  const visibility = hub.rowRoundsVisibility(
    readerOf(access, repositories),
    measured.map(({ workId }) => workId),
  );
  return measured.every(
    ({ workId, roundsVisibility }) =>
      roundsVisibility !== undefined &&
      visibility.get(workId) === roundsVisibility,
  );
}

export function workRoundsHandler({
  hub,
  viewers,
  repositories,
  now,
}: WorkRoundsOptions): Readonly<Record<"work.rounds", HubHandler>> {
  return {
    async "work.rounds"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkRoundsRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const answer = hub.workRounds(
        readerOf(access, repositories),
        message.payload.workId,
      );
      if (!answer.ok) {
        if (answer.code === "not-found")
          throw new RequestRefusal("not-found", 404);
        if (answer.code === "outside-scope")
          throw new RequestRefusal("outside-scope", 403);
        throw new RequestRefusal("unauthorized", 401);
      }
      return {
        status: 200,
        message: {
          kind: "work.rounds",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: now(),
            workId: answer.workId,
            prNumber: answer.prNumber,
            covers: [...answer.covers],
            totalRounds: answer.totalRounds,
            truncated: answer.truncated,
            keptFromMs: answer.keptFromMs,
            rounds: answer.rounds.map(
              ({ readLater, openComments, ...round }) => ({
                ...round,
                ...(readLater && request.roundReads ? { readLater } : {}),
                ...(openComments && request.reviewOpenComments
                  ? { openComments }
                  : {}),
              }),
            ),
          },
        },
      };
    },
  };
}
