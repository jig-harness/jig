import { formatJson } from "../../../../../../../plugin/shared/json-out.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import {
  fail,
  isGitSha,
  printCliErr,
  testDelaySeconds,
  testStall,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { resolveActor } from "./actor.ts";
import type { Args } from "./args.ts";
import {
  claimIsLive,
  claimLabel,
  claimRefsFor,
  claimStaleMin,
  readyClaimRef,
  removeClaim,
} from "./claims.ts";
import { removeHandoff } from "./handoff.ts";
import { holdLabelName, readCiHoldTimeline } from "./hold-label.ts";
import {
  clearAllLeases,
  clearLease,
  type Lease,
  leaseHolderLabel,
  leaseLivenessHint,
  leaseRef,
  leaseRefsFor,
  leaseStaleMin,
  liveLeasesFor,
  readLease,
} from "./lease.ts";
import { removeStateKeepingLedgerGeneration } from "./ledger-mirror.ts";
import { clearPendingVerdicts } from "./pass-handoff.ts";
import { rawTextMentionsJsonKey } from "./raw-json-key.ts";
import { clearReviewRounds } from "./review-rounds.ts";
import {
  ESCALATION_INVARIANT_MAX_LENGTH,
  PROGRESS_PHASES,
  pruneRoundPaths,
  structuralEscalationArmed,
  withProgress,
} from "./schema.ts";
import type { StateStore } from "./store.ts";

export async function setEscalatedCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  const invariant = a.invariant;
  if (invariant.length > ESCALATION_INVARIANT_MAX_LENGTH) {
    fail(
      2,
      `set-escalated: --invariant is ${invariant.length} chars, over the ${ESCALATION_INVARIANT_MAX_LENGTH}-char cap — state the claim more tersely rather than relying on truncation`,
    );
  }
  if (/[\n\r]/.test(invariant)) {
    fail(
      2,
      "set-escalated: --invariant must not contain a newline — state the claim as one sentence",
    );
  }
  await store.update((s) => {
    if (s.rounds < 1) {
      fail(
        2,
        `set-escalated: #${pr} has not counted a round yet (rounds=0) — run drive-status.ts (which bumps first) or drive-state.ts bump-round/bump-attempt before acknowledging an escalation`,
      );
    }
    if (!structuralEscalationArmed(s)) {
      fail(
        2,
        `set-escalated: #${pr} has no armed structural escalation to acknowledge — record-paths a qualifying same-file pair (or check drive-status.ts's structuralEscalationDue) before acknowledging one`,
      );
    }
    const lastEscalatedRound = s.rounds;
    return {
      ...s,
      lastEscalatedRound,
      lastEscalatedInvariant: invariant,
      roundPaths: pruneRoundPaths(s.roundPaths, lastEscalatedRound),
    };
  });
  writeCliStdout(`${store.read().state.lastEscalatedRound}\n`);
  return 0;
}

export async function bumpAttemptCommand(
  store: StateStore,
  a: Args,
): Promise<number> {
  if (a.sha === "") fail(2, "bump-attempt requires --head SHA");
  await store.update((s) =>
    s.attemptsHead === a.sha
      ? { ...s, attempts: s.attempts + 1 }
      : {
          ...s,
          attempts: 1,
          attemptsHead: a.sha,
          lastReflectedAttempts: 0,
        },
  );
  writeCliStdout(`${store.read().state.attempts}\n`);
  return 0;
}

export async function refundAttemptCommand(store: StateStore): Promise<number> {
  await store.update((s) =>
    s.attempts > 0 ? { ...s, attempts: s.attempts - 1 } : s,
  );
  writeCliStdout(`${store.read().state.attempts}\n`);
  return 0;
}

export async function setCiHoldCommand(
  store: StateStore,
  a: Args,
): Promise<number> {
  if (process.env.DRIVE_PR_ALLOW_TEST_CI_HOLD_SEED !== "1") {
    fail(
      2,
      "set-ci-hold: test-only fixture seeding, requires DRIVE_PR_ALLOW_TEST_CI_HOLD_SEED=1 — a real driver must never write unvalidated ci:hold evidence; use ci-hold.ts ensure/release instead",
    );
  }
  if (a.phaseName !== "held" && a.phaseName !== "released") {
    fail(2, "set-ci-hold requires --set held|released");
  }
  if (
    a.eventId === "" ||
    !isGitSha(a.sha) ||
    a.actorName === "" ||
    /\r|\n/.test(a.actorName) ||
    !Number.isFinite(parseMs(a.createdAt))
  ) {
    fail(
      2,
      "set-ci-hold requires --event-id ID --head SHA --actor-name LOGIN --created-at ISO",
    );
  }
  const checkRunWatermark = Number.parseInt(a.checkRunWatermark, 10);
  if (
    !/^\d+$/.test(a.checkRunWatermark) ||
    !Number.isSafeInteger(checkRunWatermark) ||
    checkRunWatermark <= 0
  ) {
    fail(2, "held/released ci-hold state requires --check-run-watermark ID");
  }
  await store.update((s) => ({
    ...s,
    ciHold:
      a.phaseName === "held"
        ? {
            phase: "held",
            eventId: a.eventId,
            addedAtHead: a.sha,
            actor: a.actorName,
            createdAt: a.createdAt,
            checkRunWatermark,
          }
        : {
            phase: "released",
            eventId: a.eventId,
            head: a.sha,
            actor: a.actorName,
            createdAt: a.createdAt,
            checkRunWatermark,
            source: "drive",
          },
  }));
  return 0;
}

export async function progressCommand(
  store: StateStore,
  a: Args,
): Promise<number> {
  if (a.phaseArg === "") fail(2, "progress requires --phase NAME");
  if (!(PROGRESS_PHASES as readonly string[]).includes(a.phaseArg)) {
    fail(
      2,
      `progress: --phase must be one of ${PROGRESS_PHASES.join(", ")} (got '${a.phaseArg}')`,
    );
  }
  const delaySec = testDelaySeconds("DRIVE_PR_PROGRESS_TEST_DELAY", "progress");
  await testStall(delaySec);
  await store.update((s) =>
    withProgress(s, a.phaseArg, Temporal.Now.instant()),
  );
  return 0;
}

export async function leaseCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.all) {
    const self = await resolveActor();
    const live: unknown[] = liveLeasesFor(store.stateDir, pr).map((l) => ({
      ...l,
      self: l.actor === self,
    }));
    writeCliStdout(`${formatJson(live)}\n`);
    return 0;
  }
  const l = readLease(leaseRef(store.stateDir, pr, await resolveActor()));
  writeCliStdout(l === null ? "\n" : `${formatJson(l)}\n`);
  return 0;
}

export async function clearLeaseCommand(
  store: StateStore,
  pr: string,
  a: Args,
  admittedLease: Lease | null,
): Promise<number> {
  if (a.all) {
    return store.locked(async () => {
      const before = leaseRefsFor(store.stateDir, pr)
        .map(readLease)
        .filter((l): l is Lease => l !== null);
      const { removed } = await clearAllLeases(
        store.stateDir,
        pr,
        admittedLease,
        false,
      );
      if (removed.length === 0) {
        printCliErr(
          `drive-state.ts: no drive leases on PR #${pr} from any working tree — nothing to clear.`,
        );
        return 0;
      }
      printCliErr(
        `drive-state.ts: cleared ${removed.length} drive lease(s) on PR #${pr}, from EVERY working tree:`,
      );
      for (const l of before) {
        printCliErr(
          `  ${l.worktree || l.actor} — ${leaseHolderLabel(l)}, last seen ${l.lastSeen} ('${l.command}')`,
        );
      }
      return 0;
    });
  }
  const gone = await store.locked(() => clearLease(store.stateDir, pr));
  if (gone.lease === null && gone.treeLease === null) {
    printCliErr(
      `drive-state.ts: no drive lease on PR #${pr} from this working tree — nothing to clear.`,
    );
    return 0;
  }
  if (gone.lease !== null) {
    printCliErr(
      `drive-state.ts: cleared PR #${pr}'s drive lease (${leaseHolderLabel(gone.lease)}, last seen ${gone.lease.lastSeen}).`,
    );
  }
  if (gone.treeLease !== null) {
    printCliErr(
      `drive-state.ts: cleared this working tree's TREE lease (${leaseHolderLabel(gone.treeLease)}, was on PR #${gone.treeLease.pr}, last seen ${gone.treeLease.lastSeen}).`,
    );
  }
  return 0;
}

const OWNED_CI_HOLD_PHASES = new Set(["held", "acquiring", "releasing"]);

type LocalCiHoldEvidence =
  | { kind: "absent" }
  | { kind: "owned" }
  | { kind: "released" }
  | { kind: "unknown"; rawMentions: boolean };

function classifyStoredCiHold(text: string): LocalCiHoldEvidence {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw.ciHold === null) return { kind: "absent" };
    if (
      typeof raw.ciHold === "object" &&
      raw.ciHold !== null &&
      !Array.isArray(raw.ciHold)
    ) {
      const phase = (raw.ciHold as Record<string, unknown>).phase;
      if (typeof phase === "string" && OWNED_CI_HOLD_PHASES.has(phase)) {
        return { kind: "owned" };
      }
      if (phase === "released") return { kind: "released" };
    }
    return { kind: "unknown", rawMentions: false };
  } catch {
    return {
      kind: "unknown",
      rawMentions: rawTextMentionsJsonKey(text, "ciHold"),
    };
  }
}

async function checkResetCiHoldBlock(
  store: StateStore,
  pr: string,
): Promise<number | null> {
  const text = store.stored();
  if (text === null) return null;
  const local = classifyStoredCiHold(text);
  if (local.kind === "absent") return null;
  if (local.kind === "owned") {
    printCliErr(
      `drive-state.ts: refusing to reset PR #${pr} while this drive still owns '${holdLabelName()}'.\n  Resetting would erase the only event id that authorizes its eventual removal. Let the drive converge and release it, or reconcile the live label with ci-hold.ts first.`,
    );
    return 9;
  }
  if (local.kind === "released") {
    printCliErr(
      `drive-state.ts: refusing to reset PR #${pr} while it holds a released '${holdLabelName()}' transition.\n  GitHub's label timeline never returns to empty once any transition has happened, so erasing this record would make ci-hold.ts final-ready reject every future head permanently — there would be no persisted transition to validate freshness against, and no way to reconstruct which one used to be current. Reconcile the live label with ci-hold.ts instead of resetting.`,
    );
    return 9;
  }
  const liveTimeline = await readCiHoldTimeline(pr);
  if (local.rawMentions || liveTimeline === null || liveTimeline.length !== 0) {
    printCliErr(
      `drive-state.ts: refusing to reset PR #${pr} — its stored state exists but does not confirm the absence of a ${holdLabelName()} transition, and live evidence could not rule one out either.\n  A missing/malformed \`ciHold\` field, or a file that fails to parse at all, is not evidence the transition it may have recorded is gone — only an explicit \`ciHold: null\` or GitHub's live '${holdLabelName()}' timeline can confirm there is nothing to preserve. Inspect ${store.where} ('drive-state.ts get ${pr}') and PR #${pr}'s timeline by hand: if there is truly no ${holdLabelName()} evidence worth preserving, write a confirmed \`ciHold: null\` rather than reset; if there is, reconcile the live label with ci-hold.ts first.`,
    );
    return 9;
  }
  return null;
}

export async function resetCommand(
  store: StateStore,
  pr: string,
  admittedLease: Lease | null,
): Promise<number> {
  return store.locked(async () => {
    const blocked = await checkResetCiHoldBlock(store, pr);
    if (blocked !== null) return blocked;

    const { preservedForeign: preservedLeases, removed: removedLeases } =
      await clearAllLeases(store.stateDir, pr, admittedLease);
    if (preservedLeases.length > 0) {
      for (const l of preservedLeases) {
        printCliErr(
          `drive-state.ts: refusing to reset PR #${pr} — another working tree is driving it right now (${l.actor}, ${leaseHolderLabel(l)}, last seen ${l.lastSeen}).\n  Nothing has been deleted. The state and the claims are SHARED with that tree: dropping them while it is mid-dispatch lets this tree re-answer a finding it has already claimed, which duplicates a comment that cannot be withdrawn.\n  ${leaseLivenessHint(l)}\n  If it is gone, it clears itself once ${leaseStaleMin()}m pass with drive state untouched — or run 'drive-state.ts clear-lease ${pr}' from that tree to take it over, then reset.`,
        );
      }
      return 9;
    }

    const liveClaims = claimRefsFor(store.stateDir, pr).filter(claimIsLive);
    if (liveClaims.length > 0) {
      const leaseNote =
        removedLeases.length > 0
          ? `${removedLeases.length} stale session lease(s) were already swept as part of this attempt (they were not live, so nothing driving was lost) — but the state and the claims were NOT.`
          : "Nothing has been deleted.";
      printCliErr(
        `drive-state.ts: refusing to reset PR #${pr} — ${liveClaims.length} live claim(s) on held finding(s), which means a dispatch may be in flight right now.\n  ${leaseNote} A finding's answer is posted OUTSIDE the state mutex, so deleting its claim here would let the finding be answered a second time — a duplicate top-level comment that cannot be withdrawn.\n  ${liveClaims.map((f) => `  ${claimLabel(f)}`).join("\n")}\n  A claim clears itself once ${claimStaleMin()}m pass untouched, or the dispatching driver releases it. Re-run the reset after that.`,
      );
      return 9;
    }

    if (claimIsLive(readyClaimRef(store.stateDir, pr))) {
      printCliErr(
        `drive-state.ts: refusing to reset PR #${pr} — a live Ready-mark lease may protect an in-flight or unconfirmed 'gh pr ready'.\n  Wait ${claimStaleMin()}m after its last renewal, or confirm the owning mark-ready process has ended, reconcile the remote outcome, and release it with 'drive-state.ts release-ready-mark ${pr}' before resetting.`,
      );
      return 9;
    }

    removeStateKeepingLedgerGeneration(store, Number(pr));
    clearReviewRounds(store.stateDir, pr);
    clearPendingVerdicts(store.stateDir, pr);
    await removeHandoff(pr);
    for (const f of claimRefsFor(store.stateDir, pr)) removeClaim(f);
    removeClaim(readyClaimRef(store.stateDir, pr));
    return 0;
  });
}
