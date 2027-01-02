import {
  fail,
  isDigits,
  printCliErr,
  readStdinAll,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { resolvePr } from "../../../../../../../plugin/shared/drive/proc.ts";
import { resolveActor } from "./actor.ts";
import { admitAnswer, freshRulingContext } from "./admit-answer.ts";
import {
  bumpAttemptCommand,
  clearLeaseCommand,
  leaseCommand,
  progressCommand,
  refundAttemptCommand,
  resetCommand,
  setCiHoldCommand,
  setEscalatedCommand,
} from "./admin-commands.ts";
import { admitAndFenceStore } from "./admit.ts";
import { claimAdvisoryRepair } from "./advisory-repair.ts";
import { type Args, parseArgs, usage } from "./args.ts";
import { clearChurnEvidenceLost, parkChurn } from "./churn-park.ts";
import { parkBudget } from "./budget-park.ts";
import { deadlineRetries, transportRetries } from "./deadline-retries.ts";
import * as decisions from "./decisions.ts";
import { recordEvent } from "./events.ts";
import { framedPark } from "./framed-park.ts";
import {
  claimHeldCommand,
  releaseHeldCommand,
  unclaimHeldCommand,
} from "./held-claim.ts";
import {
  holdCommand,
  restoreHeldCommand,
  stampHeldCommand,
} from "./held-write.ts";
import { recordLadderVerdict, recordGrounds } from "./ladder-verdicts.ts";
import {
  parkVerifiedFindingCommand,
  recordSummaryAnswerCommand,
} from "./summary-answers.ts";
import { assertNoForeignDriveNow, type Lease } from "./lease.ts";
import { handoff, mirrorLedger, seedLedgerCommand } from "./ledger-mirror.ts";
import { quotaPark } from "./quota-park.ts";
import {
  claimReadyMarkCommand,
  commitReadyMarkCommand,
  releaseReadyMarkCommand,
  renewReadyMarkCommand,
} from "./ready-mark-commands.ts";
import { recordPathsCommand } from "./record-paths.ts";
import { setReflected } from "./reflected.ts";
import {
  bumpDriveRound,
  prospectiveReviewRound,
  ROUND_VERBS,
  reviewRound,
} from "./review-rounds.ts";
import { grantRounds } from "./round-grant.ts";
import { setTargetedChecks } from "./targeted-checks.ts";
import { recordRuling } from "./rulings.ts";
import { structuralEscalationArmed } from "./schema.ts";
import { setVerified } from "./set-verified.ts";
import { openStore, type StateStore } from "./store.ts";
import { recordTakeover } from "./takeover.ts";
import { unparkCommand } from "./unpark.ts";

export interface DriveStateExecOptions {
  env?: Record<string, string | undefined>;
}

const STDIN_COMMANDS = new Map<
  string,
  (store: StateStore, raw: string, pr: string) => Promise<number>
>([
  [
    "takeover",
    async (store, raw) => recordTakeover(store, raw, await resolveActor()),
  ],
  ["seed-ledger", seedLedgerCommand],
  [
    "record-decision",
    (store, raw, pr) => decisions.recordDecision(store, raw, pr),
  ],
  ["claim-advisory-repair", claimAdvisoryRepair],
  ["reverse-decision", decisions.reverseDecision],
  ["record-event", recordEvent],
  ["rule", (store, raw) => recordRuling(store, raw, freshRulingContext)],
  ["record-ladder", recordLadderVerdict],
  ["record-grounds", recordGrounds],
  ["record-summary-answer", recordSummaryAnswerCommand],
]);

type CommandHandler = (
  store: StateStore,
  pr: string,
  a: Args,
  admittedLease: Lease | null,
  env: Record<string, string | undefined>,
) => Promise<number>;

const COMMANDS = new Map<string, CommandHandler>([
  [
    "get",
    async (store) => {
      const { raw } = store.read();
      writeCliStdout(raw.endsWith("\n") ? raw : `${raw}\n`);
      return 0;
    },
  ],
  [
    "rounds",
    async (store, pr) => {
      writeCliStdout(`${reviewRound(store, pr)}\n`);
      return 0;
    },
  ],
  [
    "prospective-round",
    async (store, pr, a) => {
      writeCliStdout(
        `${a.sha === "" ? reviewRound(store, pr) : prospectiveReviewRound(store, pr, a.sha)}\n`,
      );
      return 0;
    },
  ],
  [
    "bump-round",
    async (store, pr, a) => {
      if (a.sha === "") fail(2, "bump-round requires --head SHA");
      writeCliStdout(`${await bumpDriveRound(store, pr, a.sha)}\n`);
      return 0;
    },
  ],
  [
    "reflected",
    async (store) => {
      writeCliStdout(`${store.read().state.lastReflectedRound}\n`);
      return 0;
    },
  ],
  ["set-reflected", async (store) => setReflected(store)],
  ["record-paths", async (store, pr, a) => recordPathsCommand(store, pr, a)],
  [
    "round-paths",
    async (store) => {
      writeCliStdout(`${JSON.stringify(store.read().state.roundPaths)}\n`);
      return 0;
    },
  ],
  [
    "escalation-due",
    async (store) => {
      writeCliStdout(`${structuralEscalationArmed(store.read().state)}\n`);
      return 0;
    },
  ],
  [
    "escalated",
    async (store) => {
      writeCliStdout(`${store.read().state.lastEscalatedRound}\n`);
      return 0;
    },
  ],
  ["set-escalated", async (store, pr, a) => setEscalatedCommand(store, pr, a)],
  ["bump-attempt", async (store, _pr, a) => bumpAttemptCommand(store, a)],
  ["refund-attempt", async (store) => refundAttemptCommand(store)],
  [
    "attempts",
    async (store) => {
      writeCliStdout(`${store.read().state.attempts}\n`);
      return 0;
    },
  ],
  [
    "verified",
    async (store) => {
      writeCliStdout(`${store.read().state.verifiedSha}\n`);
      return 0;
    },
  ],
  ["set-ci-hold", async (store, _pr, a) => setCiHoldCommand(store, a)],
  ["stamp-held", async (store, pr, a) => stampHeldCommand(store, pr, a)],
  ["set-verified", async (store, pr, a) => setVerified(pr, a.sha, store)],
  [
    "ready-marked",
    async (store) => {
      writeCliStdout(`${store.read().state.readyMarkedRound}\n`);
      return 0;
    },
  ],
  ["claim-ready-mark", async (store, pr) => claimReadyMarkCommand(store, pr)],
  [
    "renew-ready-mark",
    async (store, pr, a) => renewReadyMarkCommand(store, pr, a),
  ],
  [
    "commit-ready-mark",
    async (store, pr, a) => commitReadyMarkCommand(store, pr, a),
  ],
  [
    "release-ready-mark",
    async (store, pr, a) => releaseReadyMarkCommand(store, pr, a),
  ],
  [
    "park",
    async (store, pr, a, _lease, env) => {
      const parked = await framedPark(store, a);
      await mirrorLedger(pr, store, env);
      return parked;
    },
  ],
  ["clear-churn-evidence-lost", async (store) => clearChurnEvidenceLost(store)],
  [
    "park-churn",
    async (store, pr, a, _lease, env) => {
      const parked = await parkChurn(store, a);
      await mirrorLedger(pr, store, env);
      return parked;
    },
  ],
  [
    "park-budget",
    async (store, pr, a, _lease, env) => {
      const parked = await parkBudget(store, pr, a);
      await mirrorLedger(pr, store, env);
      return parked;
    },
  ],
  [
    "park-verified-finding",
    async (store, pr, _a, _lease, env) => {
      const parked = await parkVerifiedFindingCommand(
        store,
        await readStdinAll(),
        pr,
      );
      await mirrorLedger(pr, store, env);
      return parked;
    },
  ],
  [
    "admit-answer",
    async (store, pr, a) => admitAnswer(store, pr, a, readStdinAll),
  ],
  [
    "check-answer",
    (store, pr, a) => admitAnswer(store, pr, a, readStdinAll, true),
  ],
  [
    "class-parked-keys",
    async (store, _pr, a) => {
      if (a.parkClass === "") fail(2, "class-parked-keys requires --class C");
      for (const p of store.read().state.parked) {
        if (p.class === a.parkClass) writeCliStdout(`${p.key}\n`);
      }
      return 0;
    },
  ],
  ["unpark", async (store, _pr, a) => unparkCommand(store, a)],
  [
    "parked-keys",
    async (store) => decisions.printParkedKeys(store.read().state, "all"),
  ],
  [
    "reversal-parked-keys",
    async (store) => decisions.printParkedKeys(store.read().state, "reversals"),
  ],
  ["hold", async (store, pr, a) => holdCommand(store, pr, a)],
  [
    "held",
    async (store) => {
      writeCliStdout(`${JSON.stringify(store.read().state.held)}\n`);
      return 0;
    },
  ],
  [
    "held-keys",
    async (store) => {
      for (const h of store.read().state.held) writeCliStdout(`${h.key}\n`);
      return 0;
    },
  ],
  ["claim-held", async (store, pr, a) => claimHeldCommand(store, pr, a)],
  ["unclaim-held", async (store, pr, a) => unclaimHeldCommand(store, pr, a)],
  ["restore-held", async (store, _pr, a) => restoreHeldCommand(store, a)],
  ["release-held", async (store, pr, a) => releaseHeldCommand(store, pr, a)],
  [
    "phase",
    async (store, _pr, a) => {
      if (a.phaseName === "") fail(2, "phase requires --set NAME");
      await store.update((s) => ({ ...s, phase: a.phaseName }));
      return 0;
    },
  ],
  ["progress", async (store, _pr, a) => progressCommand(store, a)],
  ["quota-park", async (store, _pr, a) => quotaPark(store, a)],
  [
    "deadline-retries",
    async (store, _pr, a) => deadlineRetries(store, a.phaseName),
  ],
  [
    "transport-retries",
    async (store, _pr, a) => transportRetries(store, a.phaseName),
  ],
  [
    "grant-rounds",
    async (store, _pr, a) => grantRounds(store, a.phaseName, a.resetAttempts),
  ],
  [
    "set-targeted-checks",
    async (store, _pr, a) => setTargetedChecks(store, a.phaseName),
  ],
  ["handoff", async (store, pr, _a, _lease, env) => handoff(pr, store, env)],
  ["lease", async (store, pr, a) => leaseCommand(store, pr, a)],
  [
    "admit",
    async (store, pr) => {
      await assertNoForeignDriveNow(store.stateDir, pr);
      return 0;
    },
  ],
  [
    "clear-lease",
    async (store, pr, a, admittedLease) =>
      clearLeaseCommand(store, pr, a, admittedLease),
  ],
  [
    "reset",
    async (store, pr, _a, admittedLease) =>
      resetCommand(store, pr, admittedLease),
  ],
]);

async function dispatchCommand(
  store: StateStore,
  pr: string,
  a: Args,
  admittedLease: Lease | null,
  env: Record<string, string | undefined>,
): Promise<number> {
  const handler = COMMANDS.get(a.cmd);
  if (handler !== undefined) return handler(store, pr, a, admittedLease, env);
  const roundVerb = Object.hasOwn(ROUND_VERBS, a.cmd)
    ? ROUND_VERBS[a.cmd]
    : undefined;
  if (roundVerb !== undefined) return roundVerb(store, pr, a.sha);
  const fromStdin = STDIN_COMMANDS.get(a.cmd);
  if (fromStdin !== undefined)
    return fromStdin(store, await readStdinAll(), pr);
  printCliErr(`unknown command: ${a.cmd}`);
  usage();
  return 2;
}

/** Execute a `drive-state.ts` command with lease admission and guaranteed lock disposal. */
export async function executeDriveState(
  argv: readonly string[],
  opts: DriveStateExecOptions = {},
): Promise<number> {
  const a = parseArgs(argv);
  if (a.cmd === "") {
    usage();
    return 2;
  }
  const pr = await resolvePr(a.pr);
  if (!isDigits(pr)) {
    fail(2, `drive-state.ts: could not resolve a numeric PR (got '${pr}')`);
  }
  const store = await openStore(pr);
  try {
    const admittedLease = await admitAndFenceStore(store, pr, a.cmd);
    const before =
      a.cmd === "admit-answer" || a.cmd === "rule" ? store.read().raw : null;
    const env = opts.env ?? process.env;
    const code = await dispatchCommand(store, pr, a, admittedLease, env);
    if (before !== null && before !== store.read().raw)
      await mirrorLedger(pr, store, env);
    return code;
  } finally {
    store.lock.dispose();
  }
}
