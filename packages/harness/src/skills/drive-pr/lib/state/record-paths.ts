/**
 * `drive-state.ts record-paths`: file one round's finding anchors, and the
 * round's facts for the structural-churn brake, into the stored window.
 *
 * Three input forms: repeated `--path`, newline-delimited paths on stdin
 * (`--stdin`), or one JSON object on stdin (`--stdin-json`:
 * `{"paths": [...], "severe"?: bool, "blobs"?: {path: id}, "round"?: n,
 * "evidence"?: {…}}`, `churn-facts.ts`). `evidence` is what the gate observed
 * of the round, kept beside the paths for the dashboard (`round-records.ts`).
 * A `round` binds the write to that round: when a later round was counted, the
 * entry is kept (exit 3) so evidence the recheck rejected cannot be judged
 * later. `judged` withdraws exactly the facts a gate judged (exit 4, or exit 5
 * when another gate's measurement stands), and `withdraw` removes every
 * measured fact the round still carries when the pull request moved (exit 4).
 * The first two record paths alone, as they always have; only the JSON form
 * records the facts.
 */
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import {
  fail,
  printCliErr,
  readStdinAll,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  parseRoundInput,
  type RecordedRoundEvidence,
  type RoundFacts,
} from "./churn-facts.ts";
import {
  ROUND_EVIDENCE_WINDOW,
  type LedgerRoundObservation,
} from "./ledger-round-evidence.ts";
import {
  foldRoundPaths,
  normalizeRoundPathsUncapped,
  ROUND_PATHS_MAX_PER_ROUND,
} from "./round-paths.ts";
import type { RoundPaths } from "./round-paths.ts";
import { type RoundObservation, withObservedRound } from "./round-records.ts";
import type { StateStore } from "./store.ts";
import type { DriveState } from "./schema.ts";

interface RecordPathsArgs {
  paths: string[];
  stdin: boolean;
  stdinJson: boolean;
}

async function readInput(a: RecordPathsArgs): Promise<{
  paths: string[];
  facts: RoundFacts;
  round?: number;
  judged?: RoundFacts;
  withdraw?: boolean;
  evidence?: RoundObservation;
  roundEvidence?: RecordedRoundEvidence;
}> {
  if (!a.stdinJson)
    return {
      paths: a.stdin ? (await readStdinAll()).split("\n") : a.paths,
      facts: {},
    };
  const read = parseRoundInput(await readStdinAll());
  if ("problem" in read) fail(2, `record-paths --stdin-json: ${read.problem}`);
  return read;
}

/** Append `round`'s first observation, preserving any existing entry at or beyond `round` and stamping `round` last. */
export function foldRoundEvidence(
  existing: readonly LedgerRoundObservation[] | undefined,
  evidence: RecordedRoundEvidence,
  round: number,
): LedgerRoundObservation[] {
  const current = existing ?? [];
  if (round < 1 || current.some((entry) => entry.round >= round))
    return current.slice(-ROUND_EVIDENCE_WINDOW);
  const entry: LedgerRoundObservation = {
    head: evidence.head,
    newComments: evidence.newComments,
    unresolvedThreads: evidence.unresolvedThreads,
    observedAt: evidence.observedAt,
    buildFailed: evidence.buildFailed,
    hasConflict: evidence.hasConflict,
    round,
  };
  const next = [...current, entry].sort((a, b) => a.round - b.round);
  return next.slice(-ROUND_EVIDENCE_WINDOW);
}

/** Align `roundEvidence.newComments` to the companion `evidence` delta, or `null` when no delta was computed. */
function nextRoundEvidenceField(
  existing: readonly LedgerRoundObservation[] | undefined,
  roundEvidence: RecordedRoundEvidence | undefined,
  recordedNewComments: number | null | undefined,
  round: number,
): { roundEvidence?: LedgerRoundObservation[] } {
  if (roundEvidence === undefined) return {};
  const aligned: RecordedRoundEvidence = {
    ...roundEvidence,
    newComments: recordedNewComments ?? null,
  };
  return { roundEvidence: foldRoundEvidence(existing, aligned, round) };
}

export async function recordPathsCommand(
  store: StateStore,
  pr: string,
  a: RecordPathsArgs,
): Promise<number> {
  // Keyed to the CURRENT round rather than to a `--round` argument, and
  // read inside the same locked update that writes it. A caller-supplied
  // round could name one that never happened, or straddle a concurrent
  // `bump-round` and file this round's anchors under the last one — which
  // would fabricate a same-file pair out of one round's findings read
  // twice, the single false positive this signal cannot afford.
  //
  // Replace-not-append for the same reason `bump-round` counts heads: a
  // second pass on an unmoved head re-enumerates the SAME threads, and an
  // appended second entry for one round would let a drive that pushed
  // nothing arm an escalation against itself.
  //
  // Reading stdin is behind an EXPLICIT `--stdin` or `--stdin-json`, never
  // inferred from "no `--path` was given". Inferring it makes two
  // indistinguishable cases ambiguous — a round that genuinely found nothing
  // on any file, and a caller that meant to pipe paths — and resolves them by
  // BLOCKING on whatever descriptor happens to be attached: an inherited pipe
  // that never closes hangs the command with no output to say why, and a
  // terminal hangs it forever. An empty `--path` list is a real answer here,
  // so it must not be the trigger for asking a different source.
  if ([a.stdin, a.stdinJson, a.paths.length > 0].filter(Boolean).length > 1) {
    fail(2, "record-paths takes one of --path, --stdin or --stdin-json");
  }
  // Round 0 is not a counted round — `freshState` starts there and
  // `bump-round`/`bump-attempt` is what advances past it. Recording anchors
  // under it would store a `{round: 0, ...}` entry that becomes adjacent to
  // round 1's real entry the moment counting begins, letting
  // `structuralEscalationArmed` treat a pre-counting call and the actual
  // first round as a false two-round recurrence on any shared path.
  // `drive-status.ts`'s own path here always bumps first, so this only ever
  // refuses a direct, out-of-order call.
  if (store.read().state.rounds < 1) {
    fail(
      2,
      `record-paths: #${pr} has not counted a round yet (rounds=0) — run drive-status.ts (which bumps first) or drive-state.ts bump-round/bump-attempt before recording anchors`,
    );
  }
  const {
    paths: raw,
    facts,
    round: expectedRound,
    judged,
    withdraw,
    evidence,
    roundEvidence,
  } = await readInput(a);
  // The cap `foldRoundPaths` applies is silent by construction — sort,
  // then slice — so a round with genuinely more distinct anchor paths
  // than the cap loses the overflow with nothing in the stored state
  // recording that it happened. Measured here, before the write, against
  // the SAME filtering `foldRoundPaths` itself applies (never a
  // hand-rolled trim/dedupe that could drift from it), so the warning is
  // never wrong about what the cap actually dropped.
  const distinct = normalizeRoundPathsUncapped(raw);
  if (distinct.length > ROUND_PATHS_MAX_PER_ROUND) {
    printCliErr(
      `record-paths: #${pr} round ${store.read().state.rounds} has ${distinct.length} distinct anchor path(s), exceeding the ${ROUND_PATHS_MAX_PER_ROUND}-path cap — ${distinct.length - ROUND_PATHS_MAX_PER_ROUND} dropped and will not feed structuralEscalationDue`,
    );
  }
  // A write bound to a judged round (`"round"` in the JSON form) is checked
  // under the same lock that writes it: when the drive has counted a later
  // round, the entry it meant to replace is already gone, and writing now
  // would overwrite the newer observation with the older one.
  //
  // A withdrawal names either the exact facts it judged (`judged`) or, when
  // the pull request moved after the evidence was published (`withdraw`),
  // every fact the judged round still carries. The bound write never folds
  // the caller's current paths over the stored entry: a withdrawal on the
  // same round strips the stored facts in place and keeps the stored paths.
  let outcome: { code: number; message: string } = { code: 0, message: "" };
  const stripFacts = (s: DriveState, round: number): DriveState => ({
    ...s,
    roundPaths: s.roundPaths.map((e) => {
      if (e.round !== round) return e;
      const { severe: _s, blobs: _b, ...rest } = e;
      return rest;
    }),
  });
  const hasFacts = (e: RoundPaths): boolean =>
    e.severe !== undefined || e.blobs !== undefined;
  await store.update((s) => {
    const stale = expectedRound !== undefined && s.rounds !== expectedRound;
    const entry =
      expectedRound === undefined
        ? undefined
        : s.roundPaths.find((e) => e.round === expectedRound);
    if (withdraw === true) {
      if (expectedRound === undefined)
        fail(2, "record-paths: withdraw requires round");
      const recorded = entry !== undefined && hasFacts(entry);
      outcome = {
        code: 4,
        message: `record-paths: #${pr} round ${expectedRound}'s measured facts were withdrawn`,
      };
      return recorded ? stripFacts(s, expectedRound) : s;
    }
    if (judged !== undefined) {
      if (expectedRound === undefined)
        fail(2, "record-paths: judged requires round");
      if (entry === undefined || !hasFacts(entry)) {
        outcome = {
          code: 4,
          message: `record-paths: #${pr} round ${expectedRound}'s judged facts were withdrawn`,
        };
        return s;
      }
      const same =
        entry.severe === judged.severe &&
        JSON.stringify(
          Object.entries(entry.blobs ?? {}).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        ) ===
          JSON.stringify(
            Object.entries(judged.blobs ?? {}).sort(([a], [b]) =>
              a.localeCompare(b),
            ),
          );
      if (!same) {
        outcome = {
          code: 5,
          message: `record-paths: #${pr} round ${expectedRound} carries another gate's measurement; it was left in place, not withdrawn`,
        };
        return s;
      }
      outcome = {
        code: 4,
        message: `record-paths: #${pr} round ${expectedRound}'s judged facts were withdrawn`,
      };
      return stripFacts(s, expectedRound);
    }
    if (stale) {
      outcome = {
        code: 3,
        message: `record-paths: #${pr} is at round ${s.rounds}, not the round ${expectedRound} this write was bound to — nothing was written`,
      };
      return s;
    }
    const observedRounds = withObservedRound(s, evidence, currentIso());
    const recordedRound = observedRounds.roundRecords?.find(
      (entry) => entry.round === s.rounds,
    );
    return {
      ...s,
      roundPaths: foldRoundPaths(
        s.roundPaths,
        s.rounds,
        raw,
        s.lastEscalatedRound,
        facts,
      ),
      ...observedRounds,
      ...nextRoundEvidenceField(
        s.roundEvidence,
        roundEvidence,
        recordedRound?.newComments,
        s.rounds,
      ),
    };
  });
  if (outcome.message !== "") printCliErr(outcome.message);
  if (outcome.code !== 0) return outcome.code;
  writeCliStdout(`${JSON.stringify(store.read().state.roundPaths)}\n`);
  return 0;
}
