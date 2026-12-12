import { writeFileSync } from "node:fs";
import {
  ExitError,
  fail,
  printCliErr,
  sleep,
  testDelaySeconds,
  writeCliStdout,
} from "../cli.ts";
import type { Args } from "./args.ts";
import {
  claimCreate,
  claimIsLive,
  claimRefFor,
  claimStaleMin,
  claimTokenMatches,
  newClaimToken,
  removeClaim,
  tryBreakStaleClaim,
} from "./claims.ts";
import { type DriveState, withProgress } from "./schema.ts";
import type { StateStore } from "./store.ts";

async function winFindingClaimRow(
  store: StateStore,
  pr: string,
  key: string,
): Promise<{ path: ReturnType<typeof claimRefFor>; tok: string }> {
  const path = claimRefFor(store.stateDir, pr, key);
  const tok = newClaimToken();
  if (!claimCreate(path, tok)) {
    if (claimIsLive(path)) {
      fail(
        1,
        `claim-held: '${key}' is already claimed (live) — another driver appears to be dispatching it. Skip it this round.`,
      );
    }
    if (!(await tryBreakStaleClaim(path, store.lock))) {
      fail(
        1,
        `claim-held: '${key}' is already claimed (live) — found live once the coordination lock was actually held, or the lock itself could not be acquired. Skip it this round.`,
      );
    }
    if (!claimCreate(path, tok)) {
      fail(
        1,
        `claim-held: could not claim '${key}' — a concurrent claimant just beat us to it. Skip it this round.`,
      );
    }
    printCliErr(
      `claim-held: broke an abandoned claim (>${claimStaleMin()}m old) on '${key}'`,
    );
  }
  return { path, tok };
}

function validateFindingItem(
  state: DriveState,
  pr: string,
  a: Args,
  releaseOwn: () => void,
): void {
  const item = state.held.find((h) => h.key === a.key);
  if (!item) {
    releaseOwn();
    fail(
      4,
      `claim-held: '${a.key}' is not in the held batch — nothing to claim (already released, or never held).`,
    );
  }
  if (item.kind !== "finding") {
    releaseOwn();
    fail(
      2,
      `claim-held: '${a.key}' is a held '${item.kind}', not a 'finding'.`,
    );
  }
  if (item.verifiedSha !== a.pushedSha) {
    releaseOwn();
    fail(
      1,
      `claim-held: --pushed-sha ${a.pushedSha} is not the push recorded against`,
      `'${a.key}' itself (${item.verifiedSha === undefined ? "none — no push by the driver that holds it has been verified since it was held" : item.verifiedSha}).`,
      "",
      "The round's verified push binds held answers to this head. A fix-dependent",
      "marker posted for an unrelated push could mark an unresolved finding answered.",
      "",
      "Two recoveries, and which one applies is decided by the PR, not by this",
      "stored state. Check whether this finding was ALREADY answered — an earlier",
      "pass may have posted and then died before releasing it ('summary-findings.ts",
      `${pr} --json' reports its marker). If it was, the answer stands and the`,
      `entry is just stale: 'drive-state.ts release-held ${pr} --key ${a.key}`,
      "--if-present'. If it was not, re-hold it (SKILL.md § 3) so it is stamped by",
      "the push that actually carries the fix, then answer it.",
    );
  }
}

async function claimFinding(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.pushedSha === "") {
    fail(
      2,
      "claim-held --kind finding requires --pushed-sha — the round's verified head",
      "after guarded-push.ts and stamp-held (SKILL.md § 6).",
    );
  }
  const { path, tok } = await winFindingClaimRow(store, pr, a.key);
  const releaseOwn = (): void => {
    if (claimTokenMatches(path, tok)) removeClaim(path);
  };
  try {
    await store.lock.acquire();
  } catch (e) {
    releaseOwn();
    if (e instanceof ExitError) {
      fail(
        1,
        `claim-held: could not take PR #${pr}'s state lock to confirm '${a.key}' is still held — skip it this round.`,
      );
    }
    throw e;
  }
  try {
    try {
      await store.runFence();
    } catch (e) {
      releaseOwn();
      throw e;
    }
    let state: DriveState;
    try {
      state = store.read().state;
    } catch (e) {
      releaseOwn();
      printCliErr(
        `claim-held: could not read state for PR #${pr} while claiming '${a.key}' — see 'drive-state.ts get ${pr}' for what the reader reported. Refusing to guess whether '${a.key}' is still held.`,
      );
      throw e;
    }
    validateFindingItem(state, pr, a, releaseOwn);
    if (!claimTokenMatches(path, tok)) {
      fail(
        1,
        `claim-held: '${a.key}' was claimed, then something unexpected happened to it before we could confirm it — skip it this round.`,
      );
    }
  } finally {
    store.releaseExtraLock();
    store.lock.release();
  }
  writeCliStdout(`${tok}\n`);
  return 0;
}

export async function claimHeldCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.key === "") {
    fail(
      2,
      "claim-held requires --key (a held item's thread node id or finding fingerprint)",
    );
  }
  if (a.kind === "finding") return claimFinding(store, pr, a);
  if (a.kind !== "thread") {
    fail(
      2,
      `claim-held requires --kind thread|finding (got '${a.kind === "" ? "<empty>" : a.kind}')`,
    );
  }
  if (a.pushedSha === "") {
    fail(2, "claim-held --kind thread requires --pushed-sha");
  }
  return store.locked(async () => {
    const delaySec = testDelaySeconds(
      "DRIVE_PR_CLAIM_HELD_TEST_DELAY",
      "claim-held",
    );
    const signal = process.env.DRIVE_PR_CLAIM_HELD_TEST_SIGNAL;
    if (signal) writeFileSync(signal, "");
    if (delaySec > 0) await sleep(delaySec);

    const { state } = store.read();
    const item = state.held.find((h) => h.key === a.key);
    if (!item) {
      fail(4, `claim-held: no held item with key '${a.key}' for PR #${pr}.`);
    }
    if (item.kind !== "thread") {
      fail(
        2,
        `claim-held: '${a.key}' is a held '${item.kind}', not a 'thread'.`,
      );
    }
    if (item.round !== state.rounds) {
      fail(
        1,
        `claim-held: '${a.key}' was held in round ${item.round}, but the current`,
        `round is ${state.rounds}.`,
        "",
        "A round boundary was crossed since the accepted/moot reply was posted, without",
        "this thread being re-confirmed — so the push you are about to resolve it",
        "against is not verified to be the one its reply promised. Reconcile it via",
        "SKILL.md § 3 first: if the reply still stands, re-run 'drive-state.ts hold' to",
        "refresh its round before resolving; if it does not, resolve it under whichever",
        "outcome actually applies now.",
      );
    }
    if (item.verifiedSha !== a.pushedSha) {
      fail(
        1,
        `claim-held: --pushed-sha ${a.pushedSha} is not the push recorded against`,
        `'${a.key}' itself (${item.verifiedSha === undefined ? "none — no push by the driver that holds it has been verified since it was held" : item.verifiedSha}).`,
        "",
        'This is the HOLD\'s own stamp, not the PR-global ".verifiedSha": that field is',
        "moved by whichever driver pushed last, so on a PR two drivers are working",
        "concurrently it vouched for every held item, including this one's promised fix",
        "that the push never contained. The stamp is written by",
        "'drive-state.ts stamp-held' — but only onto the holds the CALLING working",
        "tree created, so a mismatch means one of: no push of yours has been verified",
        "since this hold was made; the SHA reached the PR some other way (an",
        "intervening push, a manual push, a push whose 'stamp-held' never ran); or a",
        "DIFFERENT driver made this push and it is not the one this reply was waiting",
        "on. Reconcile via SKILL.md § 3.",
      );
    }
    const next: DriveState = {
      ...state,
      held: state.held.filter((h) => h.key !== a.key),
    };
    store.write(next);
    await store.renderHandoff(next);
    writeCliStdout(`${JSON.stringify(item)}\n`);
    return 0;
  });
}

export async function unclaimHeldCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.key === "") fail(2, "unclaim-held requires --key");
  if (a.token === "") {
    fail(2, "unclaim-held requires --token (the one claim-held gave you)");
  }
  const path = claimRefFor(store.stateDir, pr, a.key);
  return store.locked(async () => {
    if (!claimTokenMatches(path, a.token)) {
      fail(
        1,
        `unclaim-held: '${a.token}' is not the live claim on '${a.key}' — nothing to release. It may already have expired or been reclaimed by someone else.`,
      );
    }
    removeClaim(path);
    return 0;
  });
}

async function releaseHeldAll(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.key !== "") fail(2, "release-held takes --key OR --all, not both");
  if (a.ifCommentUrl !== "") {
    fail(2, "--if-comment-url is a per-key guard, not valid with --all");
  }
  return store.locked(async () => {
    const { state } = store.read();
    const heldKeys = state.held.map((h) => h.key);
    if (heldKeys.length === 0) return 0;
    const contended = heldKeys.filter((k) =>
      claimIsLive(claimRefFor(store.stateDir, pr, k)),
    );
    if (contended.length > 0) {
      fail(
        1,
        `release-held --all: refusing — still has a LIVE claim on: ${contended.join(", ")}.`,
        "Another driver may be mid-dispatch on one of these. Release each key",
        "individually with --key/--token once its own dispatch finishes, or wait",
        "for the claim to go stale.",
      );
    }
    const preClearStall = testDelaySeconds(
      "DRIVE_PR_RELEASE_ALL_TEST_DELAY",
      "release-held --all",
    );
    if (preClearStall > 0) await sleep(preClearStall);
    const next: DriveState = {
      ...withProgress(state, "held-drained", Temporal.Now.instant()),
      held: [],
    };
    store.write(next);
    await store.renderHandoff(next);
    const preCleanupStall = testDelaySeconds(
      "DRIVE_PR_RELEASE_ALL_CLEANUP_TEST_DELAY",
      "release-held --all",
    );
    if (preCleanupStall > 0) await sleep(preCleanupStall);
    for (const k of heldKeys) removeClaim(claimRefFor(store.stateDir, pr, k));
    return 0;
  });
}

export async function releaseHeldCommand(
  store: StateStore,
  pr: string,
  a: Args,
): Promise<number> {
  if (a.all) return releaseHeldAll(store, pr, a);
  if (a.key === "") fail(2, "release-held requires --key K or --all");
  return store.locked(async () => {
    const { state } = store.read();
    const current = state.held.find((h) => h.key === a.key);
    if (
      a.ifCommentUrl !== "" &&
      current !== undefined &&
      current.commentUrl !== a.ifCommentUrl
    ) {
      return 0;
    }
    if (!current) {
      if (a.ifPresent) return 0;
      fail(
        1,
        `release-held: no held item with key '${a.key}' — check for a typo. Releasing`,
        "nothing and reporting success would leave the real item still held,",
        "invisibly, while the caller believes it is done.",
      );
    }
    const claim = claimRefFor(store.stateDir, pr, a.key);
    if (claimIsLive(claim) && !claimTokenMatches(claim, a.token)) {
      fail(
        1,
        `release-held: '${a.key}' has a live claim — pass the --token claim-held gave`,
        "you, or it belongs to another driver that is still (or was recently)",
        "dispatching it. Releasing it out from under that claim is exactly the",
        "double-dispatch this check exists to prevent.",
      );
    }
    const next: DriveState = {
      ...withProgress(state, "held-drained", Temporal.Now.instant()),
      held: state.held.filter((h) => h.key !== a.key),
    };
    store.write(next);
    await store.renderHandoff(next, { rethrow: true });
    removeClaim(claim);
    return 0;
  });
}
