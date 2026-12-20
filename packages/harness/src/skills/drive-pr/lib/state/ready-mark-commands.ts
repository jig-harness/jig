import { writeFileSync } from "node:fs";
import {
  fail,
  printCliErr,
  testDelaySeconds,
  testStall,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  ghCallTimeoutSeconds,
  KILL_ESCALATE_MS,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import type { Args } from "./args.ts";
import {
  claimCreate,
  claimExists,
  claimIsLive,
  claimLabel,
  claimStaleMin,
  claimTokenMatches,
  claimTouch,
  newClaimToken,
  readyClaimRef,
  removeClaim,
  tryBreakStaleClaim,
} from "./claims.ts";
import type { DriveState } from "./schema.ts";
import type { StateStore } from "./store.ts";

export async function claimReadyMarkCommand(
  store: StateStore,
  pr: string,
): Promise<number> {
  if (store.read().state.readyMarkedRound !== 0) {
    writeCliStdout("already\n");
    return 0;
  }
  const claimStall = testDelaySeconds(
    "DRIVE_PR_CLAIM_READY_TEST_DELAY",
    "claim-ready-mark",
  );
  const claimSignal = process.env.DRIVE_PR_CLAIM_READY_TEST_SIGNAL;
  if (claimSignal) writeFileSync(claimSignal, "");
  await testStall(claimStall);
  const path = readyClaimRef(store.stateDir, pr);
  const tok = newClaimToken();
  if (!claimCreate(path, tok)) {
    if (!claimExists(path)) {
      fail(
        1,
        `claim-ready-mark: cannot create ${claimLabel(path)}.`,
        "Nothing holds it, so this is not another driver holding it — the drive's",
        "database is not writable. Refusing to report contention that does not exist.",
      );
    }
    if (claimIsLive(path)) {
      writeCliStdout("already\n");
      return 0;
    }
    if (!(await tryBreakStaleClaim(path, store.lock))) {
      writeCliStdout("already\n");
      return 0;
    }
    if (!claimCreate(path, tok)) {
      writeCliStdout("already\n");
      return 0;
    }
    printCliErr(
      `claim-ready-mark: broke an abandoned ready-mark claim (>${claimStaleMin()}m old) on PR #${pr} — its driver died before 'gh pr ready' landed.`,
    );
  }
  if (store.read().state.readyMarkedRound !== 0) {
    await store.locked(async () => {
      if (claimTokenMatches(path, tok)) removeClaim(path);
    });
    writeCliStdout("already\n");
    return 0;
  }
  writeCliStdout(`claimed ${tok}\n`);
  return 0;
}

export async function renewReadyMarkCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.token === "") fail(2, "renew-ready-mark requires --token T");
  const staleMs = claimStaleMin() * 60_000;
  const callMs = ghCallTimeoutSeconds() * 1000 + KILL_ESCALATE_MS;
  if (staleMs <= callMs) {
    fail(
      2,
      `renew-ready-mark: the staleness window (${staleMs}ms, $DRIVE_PR_CLAIM_STALE_MIN=${claimStaleMin()}m) does not`,
      `exceed one outbound call's worst-case deadline (${callMs}ms — $GH_CALL_TIMEOUT=${ghCallTimeoutSeconds()}s`,
      `plus its ${KILL_ESCALATE_MS}ms kill-escalation grace), so no renewal can keep this lease live`,
      "for the whole of the 'gh pr ready' it is protecting.",
      "Another driver could reclaim it mid-call and fire the same event. Raise",
      "$DRIVE_PR_CLAIM_STALE_MIN or lower $GH_CALL_TIMEOUT — refusing rather than",
      "renewing into a window this configuration cannot cover.",
    );
  }
  const path = readyClaimRef(store.stateDir, pr);
  return store.locked(async () => {
    if (!claimTokenMatches(path, a.token)) {
      fail(
        1,
        `renew-ready-mark: PR #${pr}'s ready-mark lease is no longer yours (token mismatch, or it is gone).`,
        "Another driver reclaimed it — most likely this process was suspended past",
        `the staleness window (>${claimStaleMin()}m). Do NOT fire 'gh pr ready': that`,
        "driver may have already done so, and firing again re-triggers paid review.",
      );
    }
    claimTouch(path, a.token);
    return 0;
  });
}

export async function commitReadyMarkCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.token === "") fail(2, "commit-ready-mark requires --token T");
  const path = readyClaimRef(store.stateDir, pr);
  return store.locked(async () => {
    if (!claimTokenMatches(path, a.token)) {
      fail(
        1,
        `commit-ready-mark: PR #${pr}'s ready-mark claim is not yours (token mismatch, or the claim is gone).`,
        "Refusing to record a transition on a lease this process does not hold —",
        "another driver may have reclaimed it after this one went stale.",
      );
    }
    const { state } = store.read();
    const next: DriveState = {
      ...state,
      readyMarkedRound: Math.max(state.rounds, state.attempts, 1),
    };
    store.write(next);
    removeClaim(path);
    await store.renderHandoff(next);
    return 0;
  });
}

export async function releaseReadyMarkCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  const path = readyClaimRef(store.stateDir, pr);
  return store.locked(async () => {
    if (a.token !== "" && !claimTokenMatches(path, a.token)) {
      fail(
        1,
        `release-ready-mark: PR #${pr}'s ready-mark claim is not yours (token mismatch, or the claim is gone).`,
      );
    }
    removeClaim(path);
    return 0;
  });
}
