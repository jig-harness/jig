// Scope: the viewer read for how busy each host's slots were (`health.use`).
// Only for a viewer who sees the whole fleet: a narrower scope may see a shared
// host, never which models it runs. The figures cover all work, so a viewer who
// misses a repository the Hub serves gets them withheld. Figures come from the
// Hub's own records and are read at most once a minute, whoever asks: one read
// serves every page that asks while it runs, in short pieces with the event
// loop free between them.
import {
  HEALTH_USE_MAX_HOSTS,
  type HealthUseRequest,
} from "@jig/protocol/health-use";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { AccountUse } from "../storage/account-use.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";
import { coversAllRepositories } from "./repository-scope.ts";

const FRESH_MS = 60_000;

/** Lets the timers and requests that are waiting run before the next piece. */
const nextTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

export interface HealthUseOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "accountUsePieces">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

export function healthUseHandler({
  hub,
  viewers,
  repositories,
  now,
}: HealthUseOptions): Readonly<Record<"health.use", HubHandler>> {
  type Kept = { readonly atMs: number; readonly use: AccountUse };
  let kept: Kept | undefined;
  let reading: Promise<Kept> | undefined;
  const readPieces = async (nowMs: number): Promise<Kept> => {
    const pieces = hub.accountUsePieces(nowMs);
    for (;;) {
      const piece = pieces.next();
      if (piece.done) return { atMs: nowMs, use: piece.value };
      await nextTurn();
    }
  };
  const read = async (nowMs: number): Promise<Kept> => {
    if (kept && nowMs - kept.atMs < FRESH_MS && nowMs >= kept.atMs) return kept;
    reading ??= readPieces(nowMs)
      .then((fresh) => {
        kept = fresh;
        return fresh;
      })
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };
  return {
    async "health.use"(request) {
      const { access } = sessionOf(request);
      const message = request.message as HealthUseRequest;
      const allowed = async () => {
        await checkAuthority(hub, request.signal);
        viewerValue(viewers.verifyAccess(access));
        if (access.fleetScope !== "all")
          throw new RequestRefusal("outside-scope");
      };
      await allowed();
      const withheld = !coversAllRepositories(
        repositories,
        access.repositories,
      );
      const nowMs = now();
      const { atMs, use } = withheld
        ? {
            atMs: nowMs,
            use: { hosts: [], waitingForHost: 0, waitingForApproval: 0 },
          }
        : await read(nowMs);
      // The read lets other work run: the grant or the hub's authority may
      // have ended meanwhile.
      await allowed();
      const visible = use.hosts
        .filter(({ hostId }) => access.visibleHostIds.includes(hostId))
        .sort((a, b) => b.slots - a.slots);
      const hosts = visible.slice(0, HEALTH_USE_MAX_HOSTS);
      return {
        status: 200,
        message: {
          kind: "health.use",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: atMs,
            hosts,
            hostsLeftOut: visible.length - hosts.length,
            withheld,
            waitingForHost: use.waitingForHost,
            waitingForApproval: use.waitingForApproval,
          },
        },
      };
    },
  };
}
