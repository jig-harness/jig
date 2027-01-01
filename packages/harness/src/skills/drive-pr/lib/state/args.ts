import {
  fail,
  printCliErr,
  valueAfter,
} from "../../../../../../../plugin/shared/drive/cli.ts";

export function usage(): void {
  printCliErr(`usage: drive-state.ts <command> [PR] [flags]

  get          [PR]                 whole state as JSON
  rounds       [PR]                 the PR's review round
  bump-round   [PR] --head SHA      count a NEW head as the drive's round
  count-round  [PR] --head SHA      count a head for a hand-driven loop
  open-rounds  [PR]                 rounds since that loop last converged
  settle-rounds [PR]                settle them at its convergence
  attempts     [PR]                 passes made on the current head
  bump-attempt [PR] --head SHA      count a pass on this head
  refund-attempt [PR]               give back one pass counted on this head
  verified     [PR]                 last green-verified SHA ('' if none)
  stamp-held  [PR] --sha SHA [--unheld-ci-repair]
                                    stamp this pushed SHA onto this working
                                    tree's own held items (no global verify)
  set-verified [PR] --sha SHA       record a globally green-verified SHA;
                                    refuses held, stale, non-open, or pre-unlabel CI
  set-ci-hold [PR] --set held|released --event-id ID --head SHA --check-run-watermark ID
               --actor-name LOGIN --created-at ISO [--check-run-watermark ID]
                                    TEST-ONLY fixture seeding (requires env
                                    DRIVE_PR_ALLOW_TEST_CI_HOLD_SEED=1) — no
                                    production caller; unvalidated evidence
  ready-marked [PR]                 round 'gh pr ready' was CONFIRMED at
                                    (0 = never); see mark-ready.ts
  claim-ready-mark [PR]             take the transition's lease; prints
                                    'claimed <token>' or 'already'
  renew-ready-mark [PR] --token T   prove the lease is still yours and reset
                                    its clock, right before 'gh pr ready'
  commit-ready-mark [PR] --token T  record the CONFIRMED transition and
                                    release the lease
  release-ready-mark [PR] [--token T]
                                    give the lease back recording nothing, so
                                    the next round retries immediately
  reflected    [PR]                 round a /reflect was last recorded at
  set-reflected [PR]                record a completed /reflect at the current round
  record-paths [PR] [--path P]... | [--stdin] | [--stdin-json]
                                    record THIS round's reviewer-finding anchor paths
  round-paths  [PR]                 the recorded per-round anchor paths as JSON
  escalation-due [PR]               'true' when structural escalation is armed
  escalated    [PR]                 round a structural escalation was last acknowledged at
  set-escalated [PR] [--invariant "<one sentence>"]
                                    acknowledge the armed structural escalation
  park         [PR] --key K --kind thread|finding --class C  (decision record on stdin)
  park-churn   [PR] --round R      the structural-churn brake's park (decision record on stdin)
  clear-churn-evidence-lost [PR]   clear the cut-evidence marker after inspection
  park-budget  [PR] --round R --head SHA --changed-lines N --budget B
                                    park the size-budget crossing decision (generated from the validated crossing)
  park-verified-finding [PR]       park a re-emitted verified summary finding (JSON on stdin)
  record-summary-answer [PR]       record a summary-finding answer's head and verified flag (JSON on stdin)
  record-decision [PR]              a decision the agent took, JSON on stdin
  claim-advisory-repair [PR]        charge one answered fix receipt, {key,resolvedAt} on stdin
  reverse-decision [PR]             a person's reversal of a provisional decision, JSON on stdin
  record-event [PR]                 a self-restart or re-arm, JSON on stdin
  rule         [PR]                 the arbiter's ruling on a thread, JSON on stdin
  admit-answer [PR] --kind thread --key K [--outcome O] | --kind finding (answers on stdin)
                                    may the drive decline this finding? 7: not without an agreeing ruling
  admit-answer [PR] --kind posted-thread --key K [--outcome O] | --kind posted-finding (answers on stdin)
                                    the admitted answer was posted: record its decline as delivered
  check-answer [PR]                 admit-answer's question again right before the write; records nothing
  record-grounds [PR]               the pass's grounds judgment of a severe finding, {key,severity,grounds} on stdin
  unpark       [PR] --key K [--key K …] [--stdin]  unpark keys
  parked-keys  [PR]                 newline-delimited keys
  class-parked-keys [PR] --class C  newline-delimited keys of the parks under class C
  hold        [PR] --key K --kind thread|finding --outcome OUTCOME
               [--comment-url URL] [--unconfirmed]
  held         [PR]                 the held batch as JSON
  held-keys    [PR]                 newline-delimited keys
  claim-held   [PR] --key K --kind thread|finding --pushed-sha SHA
  unclaim-held [PR] --key K --token T
  restore-held [PR] --key K --kind thread --outcome accepted|moot
               --round R --comment-url URL --actor A --verified-sha SHA
  release-held [PR] --key K [--if-present] [--token T]
               [--if-comment-url URL] | --all
  phase        [PR] --set NAME      record the current phase
  progress     [PR] --phase NAME    stamp a GENUINE progress event
  quota-park   [PR] --vendor V --window W [--reset-at ISO] [--account HASH]
  takeover     [PR]                 record a drive.ts --take-over (JSON on stdin)
  deadline-retries [PR] --set bump|clear
  transport-retries [PR] --set bump|clear
  grant-rounds [PR] --set N [--reset-attempts]
  set-targeted-checks [PR] --set on|off   record or withdraw the drive's opt-in to the targeted local checks
  handoff      [PR]                 (re)write the handoff file, and the ledger under a driver
  seed-ledger  [PR]                 lay a newer ledger over this state (its body on stdin)
  admit        [PR]                 exit 0 if this tree may act on this PR, 13 if
                                    another working tree is driving it;
                                    2 if $DRIVE_PR_SESSION is invalid or names a dead pid. Takes no
                                    lease and mutates nothing — for callers whose
                                    side effects leave the machine (GitHub) and so
                                    are never gated by the session lease
  lease        [PR] [--all]         the session driving this PR from this tree;
                                    --all: every LIVE lease from ANY tree, as a
                                    JSON array, each with its tree and a 'self'
                                    flag (the only reliable other-worktree check)
  clear-lease  [PR] [--all]         drop it, to take over from a session that is
                                    gone; --all drops EVERY tree's, live ones
                                    included — the deliberate cross-tree override
  reset        [PR]                 forget everything for this PR. Changes
                                    nothing while another tree's session lease
                                    is live — exit 13 at admission, or exit 9
                                    from its own sweep when that tree started
                                    driving after this one was admitted: the
                                    state and claims are shared with it

Every state-mutating command EXCEPT clear-lease takes a session lease over (this
working tree, this PR). It exits 11 when another live session in THIS tree holds
it, and 13 when another live WORKING TREE is driving this PR. clear-lease is the
way out of both, so it is deliberately not gated behind one — see
lib/state/lease.ts.`);
}

export interface Args {
  cmd: string;
  pr: string;
  key: string;
  keys: string[];
  parkedAts: string[];
  every: boolean;
  kind: string;
  reason: string;
  sha: string;
  phaseName: string;
  outcome: string;
  unconfirmed: boolean;
  unheldCiRepair: boolean;
  resetAttempts: boolean;
  commentUrl: string;
  all: boolean;
  pushedSha: string;
  restoreRound: string;
  ifPresent: boolean;
  token: string;
  ifCommentUrl: string;
  actor: string;
  verifiedSha: string;
  eventId: string;
  actorName: string;
  createdAt: string;
  checkRunWatermark: string;
  paths: string[];
  stdin: boolean;
  stdinJson: boolean;
  invariant: string;
  phaseArg: string;
  vendor: string;
  window: string;
  resetAt: string;
  account: string;
  parkClass: string;
  changedLines: string;
  budget: string;
}

type ValueField = Exclude<
  { [K in keyof Args]: Args[K] extends string ? K : never }[keyof Args],
  "cmd" | "pr"
>;

const VALUE_FLAGS: Readonly<Record<string, ValueField>> = {
  "--kind": "kind",
  "--reason": "reason",
  "--head": "sha",
  "--sha": "sha",
  "--pushed-sha": "pushedSha",
  "--round": "restoreRound",
  "--token": "token",
  "--set": "phaseName",
  "--outcome": "outcome",
  "--comment-url": "commentUrl",
  "--if-comment-url": "ifCommentUrl",
  "--actor": "actor",
  "--actor-name": "actorName",
  "--event-id": "eventId",
  "--created-at": "createdAt",
  "--check-run-watermark": "checkRunWatermark",
  "--verified-sha": "verifiedSha",
  "--invariant": "invariant",
  "--phase": "phaseArg",
  "--vendor": "vendor",
  "--window": "window",
  "--reset-at": "resetAt",
  "--account": "account",
  "--class": "parkClass",
  "--changed-lines": "changedLines",
  "--budget": "budget",
};

const ARG_DEFAULTS: Omit<Args, "cmd" | "paths" | "keys" | "parkedAts"> = {
  pr: "",
  key: "",
  every: false,
  kind: "",
  reason: "",
  sha: "",
  phaseName: "",
  outcome: "",
  unconfirmed: false,
  unheldCiRepair: false,
  resetAttempts: false,
  commentUrl: "",
  all: false,
  pushedSha: "",
  restoreRound: "",
  ifPresent: false,
  token: "",
  ifCommentUrl: "",
  actor: "",
  verifiedSha: "",
  eventId: "",
  actorName: "",
  createdAt: "",
  checkRunWatermark: "",
  stdin: false,
  stdinJson: false,
  invariant: "",
  phaseArg: "",
  vendor: "",
  window: "",
  resetAt: "",
  account: "",
  parkClass: "",
  changedLines: "",
  budget: "",
};

const BOOL_FLAGS: Readonly<
  Record<
    string,
    | "unconfirmed"
    | "unheldCiRepair"
    | "resetAttempts"
    | "ifPresent"
    | "every"
    | "stdin"
    | "stdinJson"
    | "all"
  >
> = {
  "--unconfirmed": "unconfirmed",
  "--unheld-ci-repair": "unheldCiRepair",
  "--reset-attempts": "resetAttempts",
  "--if-present": "ifPresent",
  "--every": "every",
  "--stdin": "stdin",
  "--stdin-json": "stdinJson",
  "--all": "all",
};

function applyExtraArg(
  a: Args,
  argv: string[],
  i: number,
  arg: string,
): number {
  if (arg === "--key") {
    a.key = valueAfter(argv, i);
    a.keys.push(a.key);
    return i + 1;
  }
  if (arg === "--path") {
    a.paths.push(valueAfter(argv, i));
    return i + 1;
  }
  if (arg === "--parked-at") {
    a.parkedAts.push(valueAfter(argv, i));
    return i + 1;
  }
  if (arg.startsWith("--")) fail(2, `unknown flag: ${arg}`);
  a.pr = arg;
  return i;
}

export function parseArgs(inputArgv: readonly string[]): Args {
  const argv = [...inputArgv];
  const cmd = argv.shift() ?? "";
  const a: Args = {
    ...ARG_DEFAULTS,
    cmd,
    keys: [],
    parkedAts: [],
    paths: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const field = Object.hasOwn(VALUE_FLAGS, arg)
      ? VALUE_FLAGS[arg]
      : undefined;
    if (field !== undefined) {
      a[field] = valueAfter(argv, i++);
      continue;
    }
    const boolField = Object.hasOwn(BOOL_FLAGS, arg)
      ? BOOL_FLAGS[arg]
      : undefined;
    if (boolField !== undefined) {
      a[boolField] = true;
      continue;
    }
    i = applyExtraArg(a, argv, i, arg);
  }
  return a;
}
