/**
 * The structural-churn brake's resumable subset on the drive ledger: how a
 * state's bounded `roundPaths` window and `churnAckRound` travel in the
 * ledger, how the parser validates them, how the size cut trims `roundPaths`
 * oldest-first without dropping `churnAckRound`, and how a takeover restores
 * both onto a clone's state.
 */
import {
  isUsableRoundPaths,
  latestStructuralRecurrence,
  pruneRoundPaths,
  ROUND_PATHS_WINDOW,
  type RoundPaths,
} from "./round-paths.ts";
import {
  OLDER_ROUND_EVIDENCE_CUT,
  ROUND_EVIDENCE_CUT,
  ROUND_EVIDENCE_WINDOW,
  type LedgerRoundObservation,
} from "./ledger-round-evidence.ts";

/** What `cut` names when the size cut drops round-path history. */
export const ROUND_PATHS_CUT = "the round paths";
export const OLDER_ROUND_PATHS_CUT = "the older round paths";

/** Whether `cut` records that round-path history was dropped. */
function hasRoundPathsCut(cut: readonly string[]): boolean {
  return cut.some((c) => c === ROUND_PATHS_CUT || c === OLDER_ROUND_PATHS_CUT);
}

/** Whether `cut` records that round evidence was dropped. */
function isRoundEvidenceCut(c: string): boolean {
  return c === ROUND_EVIDENCE_CUT || c === OLDER_ROUND_EVIDENCE_CUT;
}

/** Split stored round-path history so `roundPaths` stays within `ROUND_PATHS_WINDOW`. */
function splitRoundPaths(paths: readonly RoundPaths[]): {
  roundPaths: RoundPaths[];
  olderRoundPaths?: RoundPaths[];
} {
  const older = paths.slice(0, -ROUND_PATHS_WINDOW);
  return {
    roundPaths: paths.slice(-ROUND_PATHS_WINDOW),
    ...(older.length === 0 ? {} : { olderRoundPaths: older }),
  };
}

/** The brake's bounded evidence and acknowledgment as the ledger carries them. */
export function ledgerChurnFields(s: {
  roundPaths: readonly RoundPaths[];
  lastEscalatedRound: number;
  churnAckRound?: number;
  cutEscalationRound?: number;
  roundEvidence?: readonly LedgerRoundObservation[];
}): {
  roundPaths?: RoundPaths[];
  olderRoundPaths?: RoundPaths[];
  churnAckRound?: number;
  cutEscalationRound?: number;
  roundEvidence?: LedgerRoundObservation[];
} {
  // Keep `roundPaths` within `ROUND_PATHS_WINDOW` so existing readers accept
  // the record, and carry older unacknowledged entries (which still arm
  // structural escalation) in `olderRoundPaths`. An empty `roundPaths` array
  // stays present, distinct from a legacy ledger that never carried the field.
  return {
    ...splitRoundPaths(s.roundPaths),
    ...(s.cutEscalationRound === undefined ||
    s.cutEscalationRound <= s.lastEscalatedRound
      ? {}
      : { cutEscalationRound: s.cutEscalationRound }),
    ...(s.churnAckRound === undefined
      ? {}
      : { churnAckRound: s.churnAckRound }),
    ...(s.roundEvidence === undefined
      ? {}
      : { roundEvidence: s.roundEvidence.slice(-ROUND_EVIDENCE_WINDOW) }),
  };
}

/** Whether a ledger's optional `roundPaths` fits the stored window for `round`. */
export function isOptionalLedgerRoundPaths(
  value: unknown,
  round: unknown,
): boolean {
  if (value === undefined) return true;
  return (
    typeof round === "number" &&
    Number.isInteger(round) &&
    round >= 0 &&
    Array.isArray(value) &&
    value.length <= ROUND_PATHS_WINDOW &&
    isUsableRoundPaths(value, round, 0)
  );
}

/** Whether a ledger's optional `olderRoundPaths` holds valid entries strictly older than a full `roundPaths` window. */
export function isOptionalOlderRoundPaths(
  value: unknown,
  roundPaths: unknown,
  round: unknown,
): boolean {
  if (value === undefined) return true;
  return (
    typeof round === "number" &&
    Number.isInteger(round) &&
    round >= 0 &&
    Array.isArray(value) &&
    Array.isArray(roundPaths) &&
    (value.length === 0 || roundPaths.length === ROUND_PATHS_WINDOW) &&
    isUsableRoundPaths([...value, ...roundPaths], round, 0)
  );
}

/** Whether a ledger's optional `churnAckRound` is a round no later than `round`. */
export function isOptionalChurnAckRound(
  value: unknown,
  round: unknown,
): boolean {
  if (value === undefined) return true;
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    typeof round === "number" &&
    Number.isInteger(round) &&
    value <= round
  );
}

/**
 * Trim `roundPaths` oldest-first until the rendered body fits `limit`, keeping
 * `churnAckRound` and the newest recurrence that would lose a path entry.
 * This keeps structural escalation armed independently of the brake.
 */
export function cutRoundPathsToFit<
  L extends {
    roundPaths?: RoundPaths[];
    olderRoundPaths?: RoundPaths[];
    cutEscalationRound?: number;
    cut: string[];
  },
>(
  ledger: L,
  limit: number,
  measure: (candidate: L) => { body: string; bytes: number },
): { ledger: L; body: string } | { ledger: L } {
  const paths = [
    ...(ledger.olderRoundPaths ?? []),
    ...(ledger.roundPaths ?? []),
  ];
  const cutBefore = ledger.cut.filter(
    (c) => c !== ROUND_PATHS_CUT && c !== OLDER_ROUND_PATHS_CUT,
  );
  let current = ledger;
  let cutEscalationRound = ledger.cutEscalationRound ?? 0;
  for (let dropped = 1; dropped <= paths.length; dropped++) {
    const { olderRoundPaths: _older, ...rest } = ledger;
    const remaining = paths.slice(dropped);
    // This cut can remove the pair spanning the last dropped entry and the
    // first surviving one. Earlier iterations accounted for older pairs.
    cutEscalationRound = Math.max(
      cutEscalationRound,
      latestStructuralRecurrence(paths.slice(dropped - 1, dropped + 1)),
    );
    current = {
      ...rest,
      ...splitRoundPaths(remaining),
      ...(cutEscalationRound === 0 ? {} : { cutEscalationRound }),
      cut: [
        ...cutBefore,
        remaining.length === 0 ? ROUND_PATHS_CUT : OLDER_ROUND_PATHS_CUT,
      ],
    } as L;
    const measured = measure(current);
    if (measured.bytes <= limit)
      return { ledger: current, body: measured.body };
  }
  return { ledger: current };
}

/**
 * Whether a seeded state's structural-churn evidence is incomplete because the
 * ledger cut unacknowledged `roundPaths` entries. Entries at or before
 * `churnAckRound` are already consumed, so dropping only them loses nothing the
 * brake reads.
 */
function seededEvidenceLost(opts: {
  pathsCut: boolean;
  hasLedgerPaths: boolean;
  rewound: boolean;
  round: number;
  roundPaths: readonly RoundPaths[];
  ack: number;
  localLost: boolean;
}): boolean {
  if (opts.ack >= opts.round) return false;
  if (opts.pathsCut) {
    const oldest = opts.roundPaths[0]?.round;
    return oldest === undefined || oldest > opts.ack + 1;
  }
  return !opts.hasLedgerPaths && !opts.rewound && opts.localLost;
}

/**
 * Restore the brake's evidence, acknowledgment, and incomplete-evidence flag
 * from a ledger onto `local`. A ledger carrying `roundPaths` (or a round-paths
 * size cut) replaces `local.roundPaths`; one without (written before the field
 * existed) keeps `local.roundPaths` unless the ledger rewound behind
 * `local.rounds`. `churnAckRound` restores from the ledger whenever present,
 * and clears when the ledger rewound or carried round-path state without an
 * acknowledgment.
 */
function seededRoundPaths(
  local: RoundPaths[],
  ledger: { roundPaths?: RoundPaths[]; olderRoundPaths?: RoundPaths[] },
  rewound: boolean,
  hasLedgerPaths: boolean,
): RoundPaths[] {
  if (hasLedgerPaths)
    return [...(ledger.olderRoundPaths ?? []), ...(ledger.roundPaths ?? [])];
  return rewound ? [] : local;
}

function seededChurnAckRound(
  local: number | undefined,
  ledger: number | undefined,
  rewound: boolean,
  hasLedgerPaths: boolean,
): number | undefined {
  if (ledger !== undefined) return ledger;
  return rewound || hasLedgerPaths ? undefined : local;
}

function seededRoundEvidence(
  local: readonly LedgerRoundObservation[] | undefined,
  ledger: readonly LedgerRoundObservation[] | undefined,
  cut: readonly string[],
  rewound: boolean,
): LedgerRoundObservation[] | undefined {
  if (ledger !== undefined) return [...ledger];
  if (rewound || cut.some(isRoundEvidenceCut)) return [];
  return local === undefined ? undefined : [...local];
}

export function seedChurnFields(
  local: {
    rounds: number;
    roundPaths: RoundPaths[];
    lastEscalatedRound?: number;
    cutEscalationRound?: number;
    churnAckRound?: number;
    churnEvidenceLost?: boolean;
    roundEvidence?: readonly LedgerRoundObservation[];
  },
  ledger: {
    round: number;
    roundPaths?: RoundPaths[];
    olderRoundPaths?: RoundPaths[];
    churnAckRound?: number;
    cutEscalationRound?: number;
    cut: readonly string[];
    roundEvidence?: readonly LedgerRoundObservation[];
  },
): {
  roundPaths: RoundPaths[];
  churnAckRound?: number;
  churnEvidenceLost?: boolean;
  cutEscalationRound?: number;
  roundEvidence?: LedgerRoundObservation[];
} {
  const rewound = ledger.round < local.rounds;
  const pathsCut = hasRoundPathsCut(ledger.cut);
  const hasLedgerPaths =
    ledger.roundPaths !== undefined ||
    ledger.olderRoundPaths !== undefined ||
    pathsCut;
  const importedRoundPaths = seededRoundPaths(
    local.roundPaths,
    ledger,
    rewound,
    hasLedgerPaths,
  );
  const churnAckRound = seededChurnAckRound(
    local.churnAckRound,
    ledger.churnAckRound,
    rewound,
    hasLedgerPaths,
  );
  // Check loss before reconciling against the retained local escalation
  // acknowledgment so pruning an already-escalated entry outside the churn
  // window never manufactures a cut loss.
  const lost = seededEvidenceLost({
    pathsCut,
    hasLedgerPaths,
    rewound,
    round: ledger.round,
    roundPaths: importedRoundPaths,
    ack: churnAckRound ?? 0,
    localLost: local.churnEvidenceLost === true,
  });
  const lastEscalatedRound = rewound ? 0 : (local.lastEscalatedRound ?? 0);
  const cutEscalationRound = Math.max(
    ledger.cutEscalationRound ?? 0,
    rewound ? 0 : (local.cutEscalationRound ?? 0),
  );
  const roundPaths = pruneRoundPaths(importedRoundPaths, lastEscalatedRound);
  const roundEvidence = seededRoundEvidence(
    local.roundEvidence,
    ledger.roundEvidence,
    ledger.cut,
    rewound,
  );
  return {
    roundPaths,
    ...(churnAckRound === undefined ? {} : { churnAckRound }),
    ...(lost ? { churnEvidenceLost: true } : {}),
    ...(cutEscalationRound <= lastEscalatedRound ? {} : { cutEscalationRound }),
    ...(roundEvidence === undefined ? {} : { roundEvidence }),
  };
}
