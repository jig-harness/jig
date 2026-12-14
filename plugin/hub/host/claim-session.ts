/**
 * One process's claim calls to its hub: `claim`, `check`, `renew` and `end`
 * of the host protocol
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * Every call is an ordinary call: it has the 2-second deadline and spends
 * the tick's 10-second budget for ordinary hub calls, which the caller
 * shares with its other calls. The first call that fails, passes its
 * deadline, finds the budget spent, or meets the hub's start-up quarantine
 * marks the hub unreachable for the rest of the session, and every later
 * call answers `unreachable` at once without a request, so a slow hub costs
 * one deadline and the host claims on the forge and the tracker by itself.
 * An explicit refusal (another host holds the target, the host's free slots
 * are taken, the target is at its highest attempt) is an answer, not an
 * outage.
 *
 * The session runs in the dispatcher's tick and the change probe, with the
 * host credential; nothing here is handed to an agent session.
 */
import { isMapping } from "../../shared/config-layers.ts";
import type { SharedStage } from "../../shared/records/shared.ts";
import { callHub, type HubTarget } from "./client.ts";

/** An ordinary hub call's deadline. */
export const CLAIM_CALL_MS = 2_000;

/** The most leases one `renew` names (`plugin/hub/core/claim-wire.ts`). */
export const RENEW_BATCH = 500;

/** A claim's target as the hub names it. */
export interface HubClaimTarget {
  readonly repository: string;
  readonly stage: SharedStage;
  /** The pull request of a drive or a follow-up. */
  readonly pr?: number;
  /** The tracker item's work key of a pickup. */
  readonly item?: string;
}

/** A claim's target and the attempt the hub granted it under. */
export interface HubLease extends HubClaimTarget {
  readonly attempt: number;
}

/** What one call to the hub answered: a signed body, a coded refusal, or no answer. */
export type HubCallAnswer =
  | { readonly ok: true; readonly body: unknown }
  | {
      readonly ok: false;
      /** The hub's refusal code, when it answered one. */
      readonly protocolCode?: string;
      /** The transport's failure class, or the refusal's. */
      readonly code: string;
      readonly reason: string;
      /** The signed refusal's `error` object, for the fields beside its code (a `held` refusal's holder). */
      readonly detail?: Record<string, unknown>;
    };

/** Sends one ordinary call with `timeoutMs`, the host credential attached by the caller. */
export type HubCaller = (
  call: "claim" | "check" | "renew" | "end",
  body: Record<string, unknown>,
  timeoutMs: number,
) => Promise<HubCallAnswer>;

/** The caller over the host transport (`client.ts`), with the host credential. */
export function hubCaller(target: HubTarget, credential: string): HubCaller {
  return async (call, body, timeoutMs) => {
    const answer = await callHub<unknown>(target, call, body, {
      credential,
      timeoutMs,
    });
    if (answer.ok) return { ok: true, body: answer.value.body };
    const { protocolCode, protocolDetail, code, reason } = answer.failure;
    return {
      ok: false,
      code,
      reason,
      ...(protocolCode === undefined ? {} : { protocolCode }),
      ...(protocolDetail === undefined ? {} : { detail: protocolDetail }),
    };
  };
}

/** The tick's budget for ordinary hub calls, which the claim calls share. */
export interface HubCallBudget {
  /** Milliseconds left of the budget. */
  left(): number;
  /** Count `ms` spent on a call. */
  spend(ms: number): void;
}

/** What a grant answered. */
export type GrantResult =
  | { readonly kind: "granted"; readonly attempt: number }
  | {
      readonly kind: "held";
      /** The host holding the target, as the hub names it. */
      readonly host: string;
      readonly attempt: number;
    }
  | { readonly kind: "refused"; readonly code: string; readonly reason: string }
  | { readonly kind: "unreachable"; readonly reason: string };

/** What a check answered. */
export type CheckResult =
  | { readonly kind: "held" }
  | { readonly kind: "lost"; readonly code: string }
  | { readonly kind: "unreachable"; readonly reason: string };

/** What an end answered. */
export type EndResult =
  | { readonly kind: "ended" }
  | { readonly kind: "not-held" }
  | { readonly kind: "unreachable"; readonly reason: string };

/** How one lease of a renewal came out: renewed, lost (the hub holds it for nobody or for another), or not settled. */
export type RenewResult = "renewed" | "lost" | "unsettled";

/** The claim calls of one session. */
export interface HubClaims {
  /** Whether the hub still answers in this session. */
  reachable(): boolean;
  /** Why the hub stopped answering in this session; `null` while it answers. */
  unreachableReason(): string | null;
  /** Ask for `target`, at `attempt` at the least where given (a drive's forge attempt, so a replay can be backed). */
  grant(
    target: HubClaimTarget,
    claim: Record<string, unknown>,
    attempt?: number,
  ): Promise<GrantResult>;
  check(lease: HubLease): Promise<CheckResult>;
  end(lease: HubLease, end: Record<string, unknown>): Promise<EndResult>;
  /** Renew every lease in one call per batch of `RENEW_BATCH`; `null` when the hub did not answer. */
  renew(leases: readonly HubLease[]): Promise<RenewResult[] | null>;
}

/** Refusals that answer a grant: the target is another's, or the host may take no more. */
const GRANT_REFUSALS = new Set(["held", "slots-full", "attempt-limit"]);

/** How `target` is named on the wire. */
function wireTarget(target: HubClaimTarget): Record<string, unknown> {
  return {
    repository: target.repository,
    stage: target.stage,
    ...(target.stage === "pickup" ? { item: target.item } : { pr: target.pr }),
  };
}

function wireLease(lease: HubLease): Record<string, unknown> {
  return { ...wireTarget(lease), attempt: lease.attempt };
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * The claim calls over `send`, within `budget`. `onUnreachable` is told
 * once, with the code and the reason, when the session first marks the hub
 * unreachable.
 */
export function hubClaims(
  send: HubCaller,
  budget: HubCallBudget,
  onUnreachable: (code: string, reason: string) => void = () => undefined,
): HubClaims {
  let down: string | null = null;

  const markDown = (code: string, reason: string): string => {
    if (down === null) {
      down = reason;
      onUnreachable(code, reason);
    }
    return down;
  };

  /** One call, or the reason the hub is unreachable for it. */
  async function call(
    name: Parameters<HubCaller>[0],
    body: Record<string, unknown>,
  ): Promise<HubCallAnswer | { unreachable: string }> {
    if (down !== null) return { unreachable: down };
    const left = Math.floor(budget.left());
    if (left <= 0)
      return {
        unreachable: markDown(
          "tick-budget",
          "the tick's budget for ordinary hub calls is spent",
        ),
      };
    const began = performance.now();
    let answer: HubCallAnswer;
    try {
      answer = await send(name, body, Math.min(CLAIM_CALL_MS, left));
    } finally {
      budget.spend(Math.ceil(performance.now() - began));
    }
    return answer;
  }

  /** A failed answer that is not one of `refusals` marks the hub unreachable. */
  const outage = (
    answer: Extract<HubCallAnswer, { ok: false }>,
    refusals: ReadonlySet<string>,
  ): string | null =>
    answer.protocolCode !== undefined && refusals.has(answer.protocolCode)
      ? null
      : markDown(answer.protocolCode ?? answer.code, answer.reason);

  return {
    reachable: () => down === null,
    unreachableReason: () => down,

    async grant(target, claim, attempt) {
      const answer = await call("claim", {
        ...wireTarget(target),
        claim,
        ...(attempt === undefined ? {} : { attempt }),
      });
      if ("unreachable" in answer)
        return { kind: "unreachable", reason: answer.unreachable };
      if (answer.ok) {
        const body = answer.body;
        if (isMapping(body) && body.granted === true && count(body.attempt))
          return { kind: "granted", attempt: body.attempt };
        return {
          kind: "unreachable",
          reason: markDown("invalid-claim", "the hub's grant does not read"),
        };
      }
      const down = outage(answer, GRANT_REFUSALS);
      if (down !== null) return { kind: "unreachable", reason: down };
      if (answer.protocolCode === "held") {
        const holder = heldBy(answer);
        return { kind: "held", ...holder };
      }
      return {
        kind: "refused",
        code: answer.protocolCode ?? answer.code,
        reason: answer.reason,
      };
    },

    async check(lease) {
      const answer = await call("check", wireLease(lease));
      if ("unreachable" in answer)
        return { kind: "unreachable", reason: answer.unreachable };
      if (!answer.ok) {
        const reason = markDown(
          answer.protocolCode ?? answer.code,
          answer.reason,
        );
        return { kind: "unreachable", reason };
      }
      const body = answer.body;
      if (isMapping(body) && body.held === true) return { kind: "held" };
      if (isMapping(body) && body.held === false)
        return {
          kind: "lost",
          code: typeof body.code === "string" ? body.code : "lost",
        };
      return {
        kind: "unreachable",
        reason: markDown("invalid-check", "the hub's check does not read"),
      };
    },

    async end(lease, end) {
      const answer = await call("end", { ...wireLease(lease), end });
      if ("unreachable" in answer)
        return { kind: "unreachable", reason: answer.unreachable };
      if (answer.ok) return { kind: "ended" };
      const down = outage(answer, new Set(["not-held"]));
      return down === null
        ? { kind: "not-held" }
        : { kind: "unreachable", reason: down };
    },

    async renew(leases) {
      const results: RenewResult[] = [];
      for (let at = 0; at < leases.length; at += RENEW_BATCH) {
        const batch = leases.slice(at, at + RENEW_BATCH);
        const answer = await call("renew", { leases: batch.map(wireLease) });
        if ("unreachable" in answer) return null;
        if (!answer.ok) {
          markDown(answer.protocolCode ?? answer.code, answer.reason);
          return null;
        }
        const read = renewals(answer.body, batch.length);
        if (read === null) {
          markDown("invalid-renew", "the hub's renewal does not read");
          return null;
        }
        results.push(...read);
      }
      return results;
    },
  };
}

/** Who a `held` refusal names; the hub's refusal body carries its holder. */
function heldBy(answer: Extract<HubCallAnswer, { ok: false }>): {
  host: string;
  attempt: number;
} {
  const holder = answer.detail?.holder;
  if (isMapping(holder) && typeof holder.host === "string")
    return {
      host: holder.host,
      attempt: count(holder.attempt) ? holder.attempt : 1,
    };
  return { host: "another host", attempt: 1 };
}

/** A renewal's answer, one outcome per lease in order; null when it does not read. */
function renewals(body: unknown, expected: number): RenewResult[] | null {
  if (!isMapping(body) || !Array.isArray(body.leases)) return null;
  const leases = body.leases as unknown[];
  if (leases.length !== expected) return null;
  return leases.map((entry) => {
    const outcome = isMapping(entry) ? entry.outcome : undefined;
    if (outcome === "renewed") return "renewed";
    if (outcome === "lost" || outcome === "outside-scope") return "lost";
    return "unsettled";
  });
}
