import { randomUUID } from "node:crypto";
import {
  isLeaseRenewRequest,
  type LeaseRenewRequest,
} from "@jig/protocol/contract";
import type { QuarantineState } from "../storage/records.ts";
import { RequestRefusal } from "./refusal.ts";
import type { HubListener, HubOptions, HubReply } from "./types.ts";

/** Operations that settle, release, report or admit nothing new stay open
 * during a quarantine, including a long recovery hold waiting for a restored
 * effect: they grant no work, lease or effect. Source intake records or
 * reconciles observations, credential refresh replaces a credential under the
 * same enrollment, grant revision and scope, and a host's leave revokes its
 * enrollment and releases its leases. */
const QUARANTINE_OPERATIONS = new Set([
  "epoch.fetch",
  "host.hello",
  "host.hello.v2",
  "host.status",
  "host.held-state",
  "host.feed",
  "host.resync",
  "host.ack",
  "work.result",
  "lease.release",
  "effect.status",
  "effect.abandon",
  "effect.reconcile",
  "effect.sent-text",
  "effect.escalate",
  "jira-claim.facts",
  "jira-claim.stop",
  "tracker.observed",
  "forge.observed",
  "ci.observed",
  "intake.inventory.start",
  "intake.inventory.submit",
  "credential.refresh",
  "host.leave",
]);

export interface QuarantineContext {
  readonly quarantine: () => QuarantineState;
  readonly now: () => number;
}

/** The quarantine source for one Hub. A recovered authority answers from its
 * committed state, so a settled effect or the deadline reopens admissions
 * without a restart. Without one, only the startup deadline applies. */
export function quarantineSource(
  options: Pick<HubOptions, "authority" | "startup">,
  now: () => number,
): () => QuarantineState {
  const { authority } = options;
  if (authority) return () => authority.quarantine();
  const { quarantineEndsAtMs } = options.startup.recovery;
  return () =>
    quarantineEndsAtMs !== null && quarantineEndsAtMs > now()
      ? { active: true, endsAtMs: quarantineEndsAtMs }
      : { active: false, endsAtMs: null };
}

/** What ends an active quarantine, for a person. */
export const quarantineEnd = ({ endsAtMs }: QuarantineState): string =>
  endsAtMs === null
    ? "restored effects are settled, escalated or, for a revoked host, decided by the owner"
    : Temporal.Instant.fromEpochMilliseconds(endsAtMs).toString();

function retryMs(context: QuarantineContext, state: QuarantineState): number {
  return state.endsAtMs === null
    ? 2_000
    : Math.max(1_000, Math.min(300_000, state.endsAtMs - context.now()));
}

/** Name every lease as held by the quarantine. None is read or extended. */
function renewReply(
  context: QuarantineContext,
  { id, payload }: LeaseRenewRequest,
): HubReply {
  const { leases, ownerLeases } = payload;
  const status = "quarantine-active";
  return {
    status: 200,
    message: {
      kind: "lease.renewed",
      v: 1,
      id: randomUUID(),
      replyTo: id,
      payload: {
        serverTimeMs: context.now(),
        results: leases.map(({ leaseId }) => ({ leaseId, status })),
        ...(ownerLeases && {
          ownerResults: ownerLeases.map(({ ownerLeaseId }) => ({
            ownerLeaseId,
            status,
          })),
        }),
      },
    },
  };
}

/** Refuse an admission during quarantine, or answer a lease renewal itself.
 * Returns a reply only for the renewal; the state is read only for an
 * operation the quarantine can close. */
export function checkQuarantine(
  context: QuarantineContext,
  listener: HubListener,
  operation: string,
  message: unknown,
): HubReply | undefined {
  if (listener !== "host" || QUARANTINE_OPERATIONS.has(operation)) {
    return undefined;
  }
  const state = context.quarantine();
  if (!state.active) return undefined;
  if (operation === "lease.renew" && isLeaseRenewRequest(message))
    return renewReply(context, message);
  throw new RequestRefusal("quarantine-active", retryMs(context, state));
}
