/**
 * Shared records with the hub in front of the forge (`records.shared: hub`,
 * [design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * The forge claim stays the fence for a drive's launch and a follow-up's,
 * and the tracker's claim inside `do-item` for a pickup. The hub's grant
 * comes first:
 *
 * - **A grant before the fence.** `claim` asks the hub for the target. When
 *   the hub says another host holds it, the launch stops there and nothing
 *   is written to the forge. When it grants it, the forge claim is written
 *   and read back as on the forge medium; when the forge awards the launch
 *   to another claim, the forge wins and the grant is ended at once.
 * - **Pickups.** A pickup's work key (`{ repo, item }`) is granted by the
 *   hub alone; the forge writes nothing for it, and the tracker's claim
 *   stays the fence. Only a repository the machine file opts in
 *   (`records.pickup_claims`) asks for one, so a repository one host
 *   dispatches pays no extra call.
 * - **Re-check and end.** `check` answers as the forge does, and asks the
 *   hub as well where it fronts the claim, for the receipt. `end` and
 *   `release` write the forge's end first and then end the hub's grant.
 * - **The hub not answering.** Each call through a session the hub stopped
 *   answering in (`claim-session.ts`) goes to the forge alone, as on the
 *   forge medium, and is recorded as a fallback. A process with no session
 *   (a launch's wrapper, a person's command) uses the forge alone too and
 *   leaves its leases kept; the tick ends each grant whose launch record has
 *   ended or gone (`renew.ts`), so the host credential never leaves the
 *   dispatcher and the change probe.
 *
 * Every grant held is kept in the lease book (`leases.ts`), renewed by the
 * tick and the change probe, and replayed on the first `hello` after an
 * outage.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import {
  type ClaimAnswer,
  type ClaimCode,
  type ClaimSays,
  HUB_HOLDER,
  isPickupTarget,
  isPullTarget,
  type LaunchDraft,
  type LaunchEnd,
  nextAttempt,
  type ReadBackRule,
  type SharedClaim,
  type SharedOp,
  type SharedRecords,
  type SharedStage,
  type SharedTarget,
  sharedTargetName,
} from "../../shared/records/shared.ts";
import type { HubClaims, HubClaimTarget, HubLease } from "./claim-session.ts";
import {
  dropLease,
  fronts,
  type HeldLease,
  heldLeases,
  keepLease,
} from "./leases.ts";

/** What the hub-fronted records need beside the forge's. */
export interface HubFrontOptions {
  /** This process's hub claim session; `null` in a process that holds none. */
  hub: HubClaims | null;
  /** The dispatcher's state root, where the lease book is kept. */
  root: string;
  /** Told of each hub call and fallback, for the caller's receipt. */
  record?: (op: SharedOp) => void;
  /** Whether the hub serves `repo` for this host (its `hello` answer); every repository when absent. */
  serves?: (repo: string) => boolean;
  /** The claims a listing the caller already read holds, for the attempt a drive asks for; the forge's own `list` when absent. */
  list?: SharedRecords["list"];
}

/** A real `owner/name`, not the checkout's own placeholder. */
const SLUG = /^[^/{}\s]+\/[^/{}\s]+$/;

/** The hub's name for a claim target of `stage`. */
function hubTarget(
  target: SharedTarget,
  stage: SharedStage,
): HubClaimTarget | null {
  if (!SLUG.test(target.repo)) return null;
  if (stage === "pickup")
    return isPickupTarget(target)
      ? { repository: target.repo, stage, item: target.item }
      : null;
  return isPullTarget(target)
    ? { repository: target.repo, stage, pr: target.pr }
    : null;
}

/** What a claim tells the hub of its launch: never a host name or a login, which the hub's own enrollment names. */
function launchOf(draft: LaunchDraft): Record<string, unknown> {
  return {
    run: draft.run,
    action: draft.action,
    ...(draft.record === null ? {} : { record: draft.record }),
  };
}

/** A launch's end as the hub keeps it: its state and when, with no report text. */
function endOf(end: LaunchEnd | "released"): Record<string, unknown> {
  if (end === "released") return { state: "released" };
  return end.state === "ended"
    ? { state: "ended", at: end.at, exit: end.exit }
    : { state: "died", at: end.at };
}

/** The claim a `held` answer names: the hub's holder, which wrote no comment. */
function heldClaim(
  stage: SharedStage,
  draft: LaunchDraft,
  host: string,
  attempt: number,
): SharedClaim {
  const says: ClaimSays = {
    pr: draft.stage === "pickup" ? null : draft.pr,
    ...(draft.stage === "pickup" ? { item: draft.item } : {}),
    attempt,
    at: "",
    run: "tick",
    action: draft.action,
    record: null,
    host,
    owner: null,
    facts: null,
    change: null,
    conflictStop: false,
    end: null,
    legacy: false,
  };
  return {
    id: 0,
    stage,
    login: HUB_HOLDER,
    createdAt: "",
    trusted: true,
    says: ok(says),
  };
}

/** `forge` with the hub's grant in front of each claim. */
export function hubFronted(
  forge: SharedRecords,
  options: HubFrontOptions,
): SharedRecords {
  const { hub, root } = options;
  const note = (op: SharedOp) => options.record?.(op);
  const serves = options.serves ?? (() => true);

  /** The hub's target for a call, or `null` when this call goes to the forge alone. */
  function through(
    op: SharedOp["op"],
    target: SharedTarget,
    stage: SharedStage,
  ): HubClaimTarget | null {
    if (hub === null) return null;
    const named = hubTarget(target, stage);
    if (named === null || !serves(named.repository)) return null;
    if (hub.reachable()) return named;
    note({ op, target: sharedTargetName(target), ok: true, via: "fallback" });
    return null;
  }

  /** The kept lease fronting `target`'s claim `own`, if any. */
  function leaseOf(
    target: SharedTarget,
    stage: SharedStage | null,
    own: number,
  ): HeldLease | undefined {
    return heldLeases(root).find((lease) => {
      if (stage !== null && lease.stage !== stage) return false;
      const named = hubTarget(target, lease.stage);
      return (
        named !== null &&
        fronts(lease, named, lease.stage === "pickup" ? null : own)
      );
    });
  }

  /**
   * End `lease`'s grant and forget it. Where the hub does not answer, or
   * this process holds no session, the lease is kept: the tick ends it once
   * its launch record has ended or gone (`renew.ts`).
   */
  async function settle(
    lease: HeldLease,
    end: LaunchEnd | "released",
    op: SharedOp["op"],
    target: SharedTarget,
  ): Promise<void> {
    if (hub === null) return;
    if (!serves(lease.repository)) {
      dropLease(root, lease);
      return;
    }
    if (!hub.reachable()) {
      note({ op, target: sharedTargetName(target), ok: true, via: "fallback" });
      return;
    }
    const ended = await hub.end(lease, endOf(end));
    if (ended.kind !== "unreachable") dropLease(root, lease);
    note({
      op,
      target: sharedTargetName(target),
      ok: ended.kind !== "unreachable",
      via: ended.kind === "unreachable" ? "fallback" : "hub",
    });
  }

  /**
   * The attempt a drive's forge claim will take, which the hub is asked for
   * at the least: a replay is restored only where the forge's claim names
   * the host at the attempt the hub granted. Absent for a follow-up (always
   * attempt 1) and a pickup, and when the claims do not read.
   */
  async function forgeAttempt(
    target: SharedTarget,
    draft: LaunchDraft,
  ): Promise<number | undefined> {
    if (draft.stage !== "drive") return undefined;
    const listed = await (options.list ?? forge.list)(target, "drive");
    return listed.ok ? nextAttempt(listed.value) : undefined;
  }

  /**
   * The forge's claim behind the grant `lease`: kept while the forge awards
   * the launch to this claim, else ended, since the forge is the fence.
   */
  async function fenced(
    target: SharedTarget,
    draft: LaunchDraft,
    rule: ReadBackRule | undefined,
    lease: HubLease,
    name: string,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    const answer = await forge.claim(target, draft, rule);
    if (answer.ok && answer.value.kind === "holds") {
      keepLease(root, {
        ...lease,
        record: draft.record,
        own: draft.stage === "pickup" ? null : answer.value.id,
        at: currentMs(),
      });
      return answer;
    }
    await endGrant(
      lease,
      answer.ok && answer.value.kind === "done"
        ? { state: "ended" }
        : { state: "died", reason: "the forge awarded the launch elsewhere" },
      name,
    );
    return answer;
  }

  /** Forget `lease` and end its grant. */
  async function endGrant(
    lease: HubLease,
    end: Record<string, unknown>,
    name: string,
  ): Promise<void> {
    dropLease(root, lease);
    if (hub === null) return;
    const ended = await hub.end(lease, end);
    note({
      op: "end",
      target: name,
      ok: ended.kind !== "unreachable",
      via: ended.kind === "unreachable" ? "fallback" : "hub",
    });
  }

  /**
   * A claim on a target this host already holds a grant for. A replay of
   * the same launch goes on under that grant. Another launch leaves it as
   * it is unless the forge awards the new launch, which supersedes the one
   * the grant was for: the grant is then ended and taken again at the
   * forge's attempt, so a replay after an outage can be backed.
   */
  async function reused(
    target: SharedTarget,
    draft: LaunchDraft,
    rule: ReadBackRule | undefined,
    kept: HeldLease,
    name: string,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    if (kept.record === draft.record)
      return fenced(target, draft, rule, kept, name);
    const answer = await forge.claim(target, draft, rule);
    if (!answer.ok || answer.value.kind !== "holds" || hub === null)
      return answer;
    await endGrant(kept, { state: "died", reason: "superseded" }, name);
    const grant = await hub.grant(kept, launchOf(draft), answer.value.attempt);
    if (grant.kind === "granted")
      keepLease(root, {
        ...kept,
        attempt: grant.attempt,
        record: draft.record,
        own: draft.stage === "pickup" ? null : answer.value.id,
        at: currentMs(),
      });
    return answer;
  }

  const records: SharedRecords = {
    medium: "hub",
    list: (target, stage) => forge.list(target, stage),
    listRepository: (repo, prs, stage) =>
      forge.listRepository(repo, prs, stage),
    budget: () => forge.budget(),

    async claim(target, draft, rule) {
      const named = through("claim", target, draft.stage);
      if (named === null || hub === null)
        return forge.claim(target, draft, rule);
      const name = sharedTargetName(target);
      // The hub refuses a new grant while any claim on the target is live,
      // its own host's too: a launch replayed under a grant this host still
      // holds goes on under that grant.
      const kept = heldLeases(root).find(
        (lease) => lease.stage === draft.stage && fronts(lease, named, null),
      );
      if (kept !== undefined) return reused(target, draft, rule, kept, name);
      const grant = await hub.grant(
        named,
        launchOf(draft),
        await forgeAttempt(target, draft),
      );
      if (grant.kind === "unreachable") {
        note({ op: "claim", target: name, ok: true, via: "fallback" });
        return forge.claim(target, draft, rule);
      }
      note({ op: "claim", target: name, ok: true, via: "hub" });
      if (grant.kind === "held")
        return ok({
          kind: "held",
          by: heldClaim(draft.stage, draft, grant.host, grant.attempt),
        });
      if (grant.kind === "refused")
        return failed(
          "not-posted",
          `the hub grants no claim on ${name} (${grant.code}): ${grant.reason}`,
        );
      return fenced(
        target,
        draft,
        rule,
        { ...named, attempt: grant.attempt },
        name,
      );
    },

    async check(target, stage, own) {
      const answer = await forge.check(target, stage, own);
      const named = through("check", target, stage);
      const lease = named === null ? undefined : leaseOf(target, stage, own);
      if (hub !== null && lease !== undefined) {
        const seen = await hub.check(lease);
        note({
          op: "check",
          target: sharedTargetName(target),
          ok: seen.kind === "held",
          via: seen.kind === "unreachable" ? "fallback" : "hub",
        });
      }
      return answer;
    },

    async end(target, stage, own, ended, host) {
      const answer = await forge.end(target, stage, own, ended, host);
      const lease = leaseOf(target, stage, own);
      if (lease !== undefined) await settle(lease, ended, "end", target);
      return answer;
    },

    async release(target, own, within) {
      const answer = await forge.release(target, own, within);
      const lease = leaseOf(target, null, own);
      if (lease !== undefined)
        await settle(lease, "released", "release", target);
      return answer;
    },
  };
  return records;
}
