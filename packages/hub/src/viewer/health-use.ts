// Scope: the viewer read for how busy each host's slots were (`health.use`).
// Only for a viewer who sees the whole fleet: a narrower scope may see a shared
// host, never which models it runs. The figures cover all work, so a viewer who
// misses a repository the Hub serves gets them withheld. Figures come from the
// Hub's own records and are read at most once a minute, whoever asks.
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

const FRESH_MS = 60_000;

export interface HealthUseOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "accountUse">;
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
  let kept: { readonly atMs: number; readonly use: AccountUse } | undefined;
  const read = (nowMs: number) => {
    if (!kept || nowMs - kept.atMs >= FRESH_MS || nowMs < kept.atMs)
      kept = { atMs: nowMs, use: hub.accountUse(nowMs) };
    return kept;
  };
  return {
    async "health.use"(request) {
      const { access } = sessionOf(request);
      const message = request.message as HealthUseRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      if (access.fleetScope !== "all")
        throw new RequestRefusal("outside-scope");
      const withheld = !repositories.every(({ repoId }) =>
        access.repositories.includes(repoId),
      );
      const nowMs = now();
      const { atMs, use } = withheld
        ? {
            atMs: nowMs,
            use: { hosts: [], waitingForHost: 0, waitingForApproval: 0 },
          }
        : read(nowMs);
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
