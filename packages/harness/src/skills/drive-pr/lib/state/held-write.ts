import {
  fail,
  isDigits,
  isGitSha,
  printCliErr,
  printCliOut,
  readStdinAll,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  isFixDependentOutcome,
  isOutcome,
} from "../../../../shared/drive/outcome.ts";
import { summaryAnswerProblem } from "../summary-answer.ts";
import { isActorId, resolveActor } from "./actor.ts";
import type { Args } from "./args.ts";
import { applyUnheldCiRepair } from "./ci-actions.ts";
import {
  breakStaleClaimLocked,
  claimExists,
  claimRefFor,
  claimStaleMin,
} from "./claims.ts";
import { assertLadderAccepted } from "./ladder-verdicts.ts";
import { reviewRound } from "./review-rounds.ts";
import { type DriveState, withProgress } from "./schema.ts";
import type { StateStore } from "./store.ts";

export async function stampHeldCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.sha === "") fail(2, "stamp-held requires --sha SHA");
  if (!isGitSha(a.sha)) {
    fail(
      2,
      `stamp-held: --sha must be a full 40-character lowercase hex SHA-1 (got '${a.sha}') — the exact grammar 'git rev-parse HEAD' emits.`,
      "A looser check here (e.g. merely non-empty) lets a malformed value —",
      "CR/LF, a short SHA, stray punctuation — persist successfully and only",
      "fail isUsableState on the NEXT read, fail-closing the whole shared",
      "stored state for every driver of this PR.",
    );
  }
  const me = await resolveActor();
  let ciRepairRecorded: boolean | undefined;
  await store.update((s) => {
    const repair = a.unheldCiRepair
      ? applyUnheldCiRepair(s.ciActions, s.rounds, a.sha)
      : undefined;
    ciRepairRecorded = repair?.recorded;
    return {
      ...withProgress(s, "push-landed", Temporal.Now.instant()),
      ...(repair === undefined ? {} : { ciActions: repair.ciActions }),
      held: s.held.map((h) => {
        if (h.actor !== me) return h;
        if (
          h.kind === "finding" &&
          h.verifiedSha !== undefined &&
          claimExists(claimRefFor(store.stateDir, pr, h.key))
        ) {
          return h;
        }
        return { ...h, verifiedSha: a.sha };
      }),
    };
  });
  if (ciRepairRecorded !== undefined) {
    if (!ciRepairRecorded) {
      printCliErr(
        `stamp-held: could not retain the unheld CI repair entry for ${a.sha}: all ciActions slots are held by diagnosis receipts`,
      );
    }
    printCliOut(`ciRepairRecorded=${ciRepairRecorded}`);
  }
  return 0;
}

function assertValidHoldKey(cmd: string, key: string, emptyMsg: string): void {
  if (key === "") fail(2, emptyMsg);
  if (/[\n\r]/.test(key)) {
    fail(
      2,
      `${cmd}: --key may not contain a newline or carriage return.`,
      "held-keys is a line-delimited channel, so such a key becomes TWO match",
      "tokens and the extra one releases work nobody held.",
    );
  }
}

function validateHoldKindOptions(a: Args, kind: "thread" | "finding"): void {
  if (kind === "thread" && a.commentUrl === "") {
    fail(
      2,
      "hold --kind thread requires --comment-url — the qualifying comment's",
      "own permalink (from reply-to-thread.ts's printed url, or from",
      "list-unresolved-threads.ts's .comments[].url), so a later superseding",
      "comment — confirmed hold or not, same outcome word or not — is",
      "distinguishable from the one this hold represents.",
    );
  }
  if (kind === "finding" && (a.unconfirmed || a.commentUrl !== "")) {
    fail(
      2,
      "hold --kind finding does not accept --comment-url or --unconfirmed —",
      "both are thread-only. A finding has no single comment to point at, and",
      "its claim protocol has no round-based recovery for an unconfirmed entry.",
    );
  }
}

function validateHoldArgs(a: Args): {
  kind: "thread" | "finding";
  outcome: ReturnType<typeof isOutcome> extends true ? never : string;
} {
  assertValidHoldKey(
    "hold",
    a.key,
    "hold requires --key (a thread node id or finding fingerprint)",
  );
  if (a.kind !== "thread" && a.kind !== "finding") {
    fail(2, `hold requires --kind thread|finding (got '${a.kind}')`);
  }
  if (
    !isOutcome(a.outcome) ||
    (a.kind === "thread" && !isFixDependentOutcome(a.outcome))
  ) {
    fail(
      2,
      `hold requires an outcome allowed for ${a.kind} (got '${a.outcome}'). Only accepted and moot thread replies are held.`,
    );
  }
  validateHoldKindOptions(a, a.kind);
  return { kind: a.kind, outcome: a.outcome };
}

export async function holdCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  const { kind } = validateHoldArgs(a);
  if (!isOutcome(a.outcome)) fail(2, "invalid outcome");
  const outcome = a.outcome;
  let heldReason: string | undefined;
  if (kind === "finding") {
    const body = await readStdinAll();
    const problem = summaryAnswerProblem(a.key, body);
    if (problem !== undefined) fail(2, `hold --kind finding: ${problem}`);
    heldReason = body;
  }
  const commentUrl = a.commentUrl;
  const actor = await resolveActor();
  if (a.unconfirmed) {
    await store.update((s) =>
      (s.held ?? []).some(
        (h) =>
          h.key === a.key &&
          h.outcome === outcome &&
          h.commentUrl === commentUrl,
      )
        ? s
        : {
            ...s,
            held: [
              ...(s.held ?? []).filter((h) => h.key !== a.key),
              {
                key: a.key,
                kind,
                outcome,
                round: -1,
                commentUrl,
                actor,
                ...(heldReason === undefined ? {} : { reason: heldReason }),
              },
            ],
          },
    );
    return 0;
  }
  await store.locked(async () => {
    if (kind === "finding") {
      const claimPath = claimRefFor(store.stateDir, pr, a.key);
      if (claimExists(claimPath) && !breakStaleClaimLocked(claimPath)) {
        fail(
          1,
          `hold: '${a.key}' has a LIVE claim — another driver appears to be`,
          "dispatching it right now. Re-holding underneath an in-flight dispatch",
          "would let this record and that dispatch disagree about which push",
          `answers it. Wait for the claim to be released, or to go stale (>${claimStaleMin()}m),`,
          "and retry.",
        );
      }
    }
    const { state: stored } = store.read();
    const state: DriveState = {
      ...stored,
      rounds: Math.max(stored.rounds, reviewRound(store, pr)),
    };
    if (outcome === "accepted") assertLadderAccepted(state, a.key);
    const next: DriveState = {
      ...state,
      held: [
        ...state.held.filter((h) => h.key !== a.key),
        {
          key: a.key,
          kind,
          outcome,
          round: state.rounds,
          ...(commentUrl === "" ? {} : { commentUrl }),
          actor,
          ...(heldReason === undefined ? {} : { reason: heldReason }),
        },
      ],
    };
    store.write(next);
    await store.renderHandoff(next);
  });
  return 0;
}

function validateRestoreProvenance(a: Args): void {
  if (a.commentUrl === "") {
    fail(
      2,
      "restore-held requires --comment-url — the EXACT value 'claim-held' returned",
      "for this item before removing it, so the restored entry still represents",
      "the same reply a later reconciliation pass would compare against.",
    );
  }
  if (a.actor === "") {
    fail(
      2,
      "restore-held requires --actor — the EXACT value 'claim-held' returned for",
      "this item, so the restored hold still belongs to the driver that made its",
      "promise rather than to whichever one happened to restore it.",
    );
  }
  if (a.verifiedSha === "") {
    fail(
      2,
      "restore-held requires --verified-sha — the EXACT value 'claim-held' returned",
      "for this item. A claim only succeeds when that stamp matches --pushed-sha, so",
      "an item being restored always has one, and restoring it without would leave",
      "the retry refused for want of a stamp nothing is going to write again.",
    );
  }
  if (!isActorId(a.actor)) {
    fail(
      2,
      `restore-held: --actor must be the exact 'wt-' + 16 lowercase hex form 'claim-held' printed (got '${a.actor}').`,
      "A looser check (e.g. merely non-newline) lets a hand-composed value name",
      "a DIFFERENT worktree, handing that worktree's hold to whoever restores it.",
    );
  }
  if (!isGitSha(a.verifiedSha)) {
    fail(
      2,
      `restore-held: --verified-sha must be a full 40-character lowercase hex SHA-1 (got '${a.verifiedSha}') — the exact grammar 'claim-held' printed.`,
      "A looser check here lets a malformed value persist and only fail",
      "isUsableState on the NEXT read, fail-closing the whole shared stored state.",
    );
  }
}

function validateRestoreHeldArgs(a: Args): {
  outcome: "accepted" | "moot";
  round: number;
} {
  assertValidHoldKey("restore-held", a.key, "restore-held requires --key");
  if (a.kind !== "thread") {
    fail(
      2,
      `restore-held requires --kind thread (got '${a.kind === "" ? "<empty>" : a.kind}') — it exists only to undo a claim-held removal, which is thread-only.`,
    );
  }
  if (a.outcome !== "accepted" && a.outcome !== "moot") {
    fail(
      2,
      `restore-held requires --outcome accepted|moot (got '${a.outcome}')`,
    );
  }
  if (!isDigits(a.restoreRound)) {
    fail(
      2,
      "restore-held requires --round — the EXACT round 'claim-held' reported for this item before removing it, not the current round.",
    );
  }
  validateRestoreProvenance(a);
  return { outcome: a.outcome, round: Number.parseInt(a.restoreRound, 10) };
}

export async function restoreHeldCommand(
  store: StateStore,
  a: Args,
): Promise<number> {
  const { outcome, round } = validateRestoreHeldArgs(a);
  return store.locked(async () => {
    const { state } = store.read();
    if (state.held.some((h) => h.key === a.key)) {
      fail(
        1,
        `restore-held: '${a.key}' is already present in held — something else already restored or re-held it. Refusing to duplicate it.`,
      );
    }
    const next: DriveState = {
      ...state,
      held: [
        ...state.held,
        {
          key: a.key,
          kind: "thread",
          outcome,
          round,
          commentUrl: a.commentUrl,
          actor: a.actor,
          verifiedSha: a.verifiedSha,
        },
      ],
    };
    store.write(next);
    await store.renderHandoff(next);
    return 0;
  });
}
