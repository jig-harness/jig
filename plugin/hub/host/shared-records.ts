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
  current,
  HUB_HOLDER,
  isPickupTarget,
  isPullTarget,
  type LaunchDraft,
  type LaunchEnd,
  nextAttempt,
  open,
  type ReadBackRule,
  type SharedClaim,
  type SharedOp,
  type SharedRecords,
  type SharedStage,
  type SharedTarget,
  sharedTargetName,
} from "../../shared/records/shared.ts";
import type { HubClaims, HubClaimTarget } from "./claim-session.ts";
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
  /** The hub this host enrolled with, as the machine file pins it: the lease book's key. */
  fingerprint: string;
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

/** The attempt a replay of this host's own open launch goes on under, or `null` for any other launch. */
function replayAttempt(
  claims: readonly SharedClaim[],
  draft: LaunchDraft,
): number | null {
  if (draft.record === null) return null;
  const held = current(claims);
  if (held === null || !held.says.ok || !open(held)) return null;
  const says = held.says.value;
  return says.record === draft.record && says.host === draft.host
    ? says.attempt
    : null;
}

/** `forge` with the hub's grant in front of each claim. */
export function hubFronted(
  forge: SharedRecords,
  options: HubFrontOptions,
): SharedRecords {
  const { hub, root, fingerprint } = options;
  const note = (op: SharedOp) => options.record?.(op);
  const serves = options.serves ?? (() => true);
  // The book is indexed once for the process, so a tick applying hundreds of
  // claims reads it once rather than once per claim; this process's own
  // keeps and drops refresh the index, and a wrapper's grant in another
  // process is read at the next tick.
  let indexed: HeldLease[] | null = null;
  const book = (): HeldLease[] => (indexed ??= heldLeases(root, fingerprint));
  const identity = (lease: HeldLease): string =>
    JSON.stringify([
      lease.repository.toLowerCase(),
      lease.stage,
      lease.pr ?? null,
      lease.item ?? null,
      lease.attempt,
    ]);
  const remember = (lease: HeldLease): void => {
    keepLease(root, lease);
    if (indexed !== null) {
      const key = identity(lease);
      indexed = [...indexed.filter((one) => identity(one) !== key), lease];
    }
  };
  const forget = (lease: HeldLease): void => {
    dropLease(root, lease);
    if (indexed !== null) {
      const key = identity(lease);
      indexed = indexed.filter((one) => identity(one) !== key);
    }
  };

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
    return book().find((lease) => {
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
      forget(lease);
      return;
    }
    if (!hub.reachable()) {
      note({ op, target: sharedTargetName(target), ok: true, via: "fallback" });
      return;
    }
    const ended = await hub.end(lease, endOf(end));
    if (ended.kind !== "unreachable") forget(lease);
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
   * the host at the attempt the hub granted. A replay of this host's own
   * open launch goes on under the attempt the forge's claim already names;
   * any other launch claims the next one. Absent for a follow-up (always
   * attempt 1) and a pickup, and when the claims do not read.
   */
  async function forgeAttempt(
    target: SharedTarget,
    draft: LaunchDraft,
  ): Promise<number | undefined> {
    if (draft.stage !== "drive") return undefined;
    const listed = await (options.list ?? forge.list)(target, "drive");
    if (!listed.ok) return undefined;
    return replayAttempt(listed.value, draft) ?? nextAttempt(listed.value);
  }

  /**
   * The forge's claim behind the grant `lease`: kept while the forge awards
   * the launch to this claim, else ended, since the forge is the fence.
   */
  async function fenced(
    target: SharedTarget,
    draft: LaunchDraft,
    rule: ReadBackRule | undefined,
    lease: HeldLease,
    name: string,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    const answer = await forge.claim(target, draft, rule);
    if (answer.ok && answer.value.kind === "holds") {
      remember({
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

  /**
   * End `lease`'s grant, retaining the entry until the hub answers
   * terminally: an unreachable hub leaves it for the next tick to end, so no
   * live grant is left with no record.
   */
  async function endGrant(
    lease: HeldLease,
    end: Record<string, unknown>,
    name: string,
  ): Promise<void> {
    if (hub === null) {
      forget(lease);
      return;
    }
    const ended = await hub.end(lease, end);
    if (ended.kind === "unreachable") {
      note({ op: "end", target: name, ok: false, via: "fallback" });
      return;
    }
    forget(lease);
    note({ op: "end", target: name, ok: true, via: "hub" });
  }

  /**
   * Take the hub's grant for `target` and write the forge's claim behind
   * it. The reservation is kept before the hub commits the grant, so a lost
   * answer, a thrown forge call or a crash leaves a record the next tick can
   * reconcile; it is updated or forgotten once the answer is terminal.
   */
  async function acquire(
    target: SharedTarget,
    draft: LaunchDraft,
    rule: ReadBackRule | undefined,
    named: HubClaimTarget,
    name: string,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    if (hub === null) return forge.claim(target, draft, rule);
    const asked = await forgeAttempt(target, draft);
    const pending: HeldLease = {
      ...named,
      attempt: asked ?? 1,
      record: draft.record,
      own: null,
      at: currentMs(),
      hub: fingerprint,
    };
    remember(pending);
    const grant = await hub.grant(named, launchOf(draft), asked);
    if (grant.kind === "unreachable") {
      // The reservation is kept for the next `hello` to replay; the forge
      // claim is the fence meanwhile.
      note({ op: "claim", target: name, ok: true, via: "fallback" });
      return forge.claim(target, draft, rule);
    }
    note({ op: "claim", target: name, ok: true, via: "hub" });
    if (grant.kind === "held") {
      forget(pending);
      return ok({
        kind: "held",
        by: heldClaim(draft.stage, draft, grant.host, grant.attempt),
      });
    }
    if (grant.kind === "refused") {
      forget(pending);
      return failed(
        "not-posted",
        `the hub grants no claim on ${name} (${grant.code}): ${grant.reason}`,
      );
    }
    return fenced(
      target,
      draft,
      rule,
      { ...pending, attempt: grant.attempt },
      name,
    );
  }

  /**
   * A claim on a target this host already holds a grant for. A replay of
   * the same launch goes on under that grant, revalidated with the hub
   * first: a delayed tick or probe lets the lease lapse and another host
   * take the target, and the file alone is no proof. Another launch leaves
   * it as it is unless the forge awards the new launch, which supersedes
   * the one the grant was for: the grant is then ended and taken again at
   * the forge's attempt, so a replay after an outage can be backed.
   */
  async function reused(
    target: SharedTarget,
    draft: LaunchDraft,
    rule: ReadBackRule | undefined,
    kept: HeldLease,
    name: string,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    if (kept.record === draft.record) {
      if (hub === null) return forge.claim(target, draft, rule);
      const seen = await hub.check(kept);
      if (seen.kind === "held") return fenced(target, draft, rule, kept, name);
      if (seen.kind === "unreachable") {
        note({ op: "claim", target: name, ok: true, via: "fallback" });
        return forge.claim(target, draft, rule);
      }
      // The hub no longer holds the target for this host: take it again as
      // any other launch, and let the hub refuse it if another host has it.
      forget(kept);
      const named = hubTarget(target, draft.stage);
      if (named === null) return forge.claim(target, draft, rule);
      return acquire(target, draft, rule, named, name);
    }
    const answer = await forge.claim(target, draft, rule);
    if (!answer.ok || answer.value.kind !== "holds" || hub === null)
      return answer;
    await endGrant(kept, { state: "died", reason: "superseded" }, name);
    const grant = await hub.grant(kept, launchOf(draft), answer.value.attempt);
    if (grant.kind === "granted")
      remember({
        ...kept,
        attempt: grant.attempt,
        record: draft.record,
        own: draft.stage === "pickup" ? null : answer.value.id,
        at: currentMs(),
        hub: fingerprint,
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
      const kept = book().find(
        (lease) => lease.stage === draft.stage && fronts(lease, named, null),
      );
      if (kept !== undefined) return reused(target, draft, rule, kept, name);
      return acquire(target, draft, rule, named, name);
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

    async end(target, stage, own, ended, host, admission) {
      const answer = await forge.end(
        target,
        stage,
        own,
        ended,
        host,
        admission,
      );
      // The hub grant is settled only once the forge's own claim has ended:
      // the forge is the fence, so a failed write leaves the grant in place.
      const lease = answer.ok ? leaseOf(target, stage, own) : undefined;
      if (lease !== undefined) await settle(lease, ended, "end", target);
      return answer;
    },

    async release(target, own, within) {
      const answer = await forge.release(target, own, within);
      // The same fence as an end: a refused release leaves the grant in place.
      const lease = answer.ok ? leaseOf(target, null, own) : undefined;
      if (lease !== undefined)
        await settle(lease, "released", "release", target);
      return answer;
    },
  };
  return records;
}
