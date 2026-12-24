// Scope: the viewer read for how busy each host's slots were (`health.use`).
// Only for a viewer who sees the whole fleet: a narrower scope may see a shared
// host, never which models it runs. The figures cover all work, so a viewer who
// misses a repository the Hub serves gets them withheld. Figures come from the
// Hub's own records and are read at most once a minute, whoever asks: one read
// serves every page that asks while it runs, in short pieces with the event
// loop free between them.
import { wholeFleetAccess } from "../core/viewer/access.ts";
import {
  HEALTH_USE_MAX_HOSTS,
  type HealthUseRequest,
} from "@jig/protocol/health-use";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { AccountUse } from "../storage/account-use.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";
import { coversAllRepositories } from "./repository-scope.ts";

const FRESH_MS = 60_000;

export interface HealthUseOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "readAccountUse">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

function healthUseReply(
  replyTo: string,
  access: ViewerAccess,
  atMs: number,
  use: AccountUse,
  withheld: boolean,
) {
  const visible = use.hosts
    .filter(({ hostId }) => access.visibleHostIds.includes(hostId))
    .sort((a, b) => b.slots - a.slots);
  const hosts = visible.slice(0, HEALTH_USE_MAX_HOSTS);
  return {
    status: 200,
    message: {
      kind: "health.use" as const,
      v: 1 as const,
      id: crypto.randomUUID(),
      replyTo,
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
}

export function healthUseHandler({
  hub,
  viewers,
  repositories,
  now,
}: HealthUseOptions): Readonly<Record<"health.use", HubHandler>> {
  type Kept = { readonly atMs: number; readonly use: AccountUse };
  type Reading = {
    readonly promise: Promise<Kept>;
    readonly stop: AbortController;
    callers: number;
  };
  let kept: Kept | undefined;
  let reading: Reading | undefined;
  const fresh = (nowMs: number) =>
    kept !== undefined && nowMs - kept.atMs < FRESH_MS && nowMs >= kept.atMs;
  const start = (nowMs: number): Reading => {
    const stop = new AbortController();
    const current: Reading = {
      stop,
      callers: 0,
      promise: hub
        .readAccountUse(nowMs, stop.signal)
        .then((use) => {
          const result = { atMs: nowMs, use };
          kept = result;
          return result;
        })
        .finally(() => {
          if (reading === current) reading = undefined;
        }),
    };
    return current;
  };
  /** One read serves every caller who waits for it: a caller that leaves stops
   * waiting alone, and the read itself stops once no caller needs it. */
  const read = (nowMs: number, signal?: AbortSignal): Promise<Kept> => {
    if (fresh(nowMs))
      return signal?.aborted
        ? Promise.reject(signal.reason)
        : Promise.resolve(kept as Kept);
    reading ??= start(nowMs);
    const current = reading;
    current.callers += 1;
    return new Promise<Kept>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", leave);
        current.callers -= 1;
        return true;
      };
      const leave = () => {
        if (!finish()) return;
        if (!current.callers) {
          if (reading === current) reading = undefined;
          current.stop.abort(signal?.reason);
        }
        reject(signal?.reason);
      };
      current.promise.then(
        (result) => {
          if (finish()) resolve(result);
        },
        (error) => {
          if (finish()) reject(error);
        },
      );
      if (signal?.aborted) leave();
      else signal?.addEventListener("abort", leave, { once: true });
    });
  };
  return {
    async "health.use"(request) {
      const { access: viewer } = sessionOf(request);
      const message = request.message as HealthUseRequest;
      const access = wholeFleetAccess(viewer);
      const allowed = async () => {
        await checkAuthority(hub, request.signal);
        viewerValue(viewers.verifyAccess(viewer));
      };
      await allowed();
      if (!access) throw new RequestRefusal("outside-scope");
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
        : await read(nowMs, request.signal);
      // The read lets other work run: the grant or the hub's authority may
      // have ended meanwhile.
      await allowed();
      return healthUseReply(message.id, access, atMs, use, withheld);
    },
  };
}
