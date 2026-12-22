/**
 * The prose restatements the drive exit chapter checker reads, and what
 * each must hold. Kept apart from `terminal-states-consistency.ts`, which
 * reads them.
 */

export type CorpusRole =
  | "drive-status-header"
  | "skill-md-table"
  | "pipe-table-exit-first";

export interface CorpusFile {
  readonly path: string;
  readonly role: CorpusRole;
  /**
   * Population floor for THIS file (a scan that finds too few pairs fails
   * rather than passing vacuously).
   * Defaults to `DEFAULT_MIN_PAIRS` for a file whose table is built out of
   * bare state identifiers; `README.md`'s table is deliberately
   * human-prose ("what you do now" — see its own section heading)
   * and only NAMES its canonical state inline (see EXTRACTION STRATEGY in
   * `terminal-states-consistency.ts`) for the rows that document a real, `evaluate.ts`-bound state or
   * class label — the driver-only rows stay unannotated, matching
   * `references/terminal-states.md`'s own convention — so its floor is set
   * to match what a healthy scan of THAT file actually finds, not lowered
   * globally and weakening the check everywhere else.
   *
   * A LOWER BOUND ONLY — it catches a table reformatted into nothing this
   * extractor recognizes, but not a single real row silently disappearing
   * (renamed, deleted, turned into unrecognized prose) while the file's
   * total row count stays at or above this number: on the real corpus
   * today every file's true population is `requiredIdentifiers.length`,
   * which is `>=` this floor for every real entry below, so there is slack
   * to lose a row into and still clear it (measured: 2 rows' worth of slack
   * on the header, 1 on `references/terminal-states.md`).
   * `requiredIdentifiers` below is what actually closes that gap; this field
   * stays as the cheap belt-and-suspenders population floor, and as
   * the ONLY completeness check a `DRIVE_PR_TERMINAL_STATES_TEST_FILES`
   * fixture gets unless it also sets the companion
   * `DRIVE_PR_TERMINAL_STATES_TEST_REQUIRED` env var (see
   * `testRequiredIdentifiers`).
   */
  readonly minPairs?: number;
  /**
   * The EXACT set of state/class-label identifiers this file is expected to
   * document — every one of them must survive extraction, not merely enough
   * pairs to clear `minPairs`. This is the fix for the gap `minPairs` alone
   * leaves open (see its own doc comment): a row that silently vanishes
   * while the file's total count stays above the floor is invisible to a
   * count-only check but not to a set-membership one. Pinned verbatim
   * against each file's own current,
   * known-good content — computed once by running the real extractor over
   * the real file and reading back its output, not re-derived from
   * `TERMINAL_STATES` by a formula, because which subset of the vocabulary
   * each file chooses to document is a per-file editorial decision (e.g.
   * `SKILL.md` names `PASS_DEADLINE`/`QUOTA_PARKED` despite them being
   * `driver-only`, while `README.md` does not) that no formula can
   * safely re-derive without guessing at intent. `undefined` on every real
   * `CORPUS_FILES` entry means "skip this check for this file" — never true
   * for a real entry today, since every one below sets it. A
   * `DRIVE_PR_TERMINAL_STATES_TEST_FILES` fixture leaves it unset too UNLESS
   * the companion `DRIVE_PR_TERMINAL_STATES_TEST_REQUIRED` env var is also
   * set (see `testRequiredIdentifiers()`) — that is how
   * `terminal-states-required-identifiers.test.ts` exercises this check end to end
   * through `runCheck()`, on a synthetic fixture, without touching the real
   * corpus files at all.
   */
  readonly requiredIdentifiers?: readonly string[];
  /**
   * Bound a pipe-table extraction to the SECTION starting at this exact
   * (trimmed) heading line, up to the next level-2 (`## `) heading or EOF.
   * Without a bound, `extractPipeTable` scans every pipe-table row in the
   * whole file — an unrelated table elsewhere in the same file whose first
   * cells are bare small numbers could gain a row pairing a number with an
   * ALL-CAPS token, which would be silently absorbed as a false pair. Unused
   * by `drive-status-header`, whose own regex already only matches the doc
   * comment's tightly-aligned rows and needs no section bound.
   */
  readonly heading?: string;
  /**
   * This file/section documents `drive.ts`'s OWN operator-facing exit for a
   * state `drive.ts` remaps (today only `CONVERGED`, which `drive-status.ts`
   * itself exits `3` for but `drive.ts` remaps to `0` — see
   * `TERMINAL_STATES.CONVERGED.additionalExitCodes`'s own doc comment).
   * `README.md` is an operator-facing doc that shows ONLY the remapped
   * code for such a state, never `drive-status.ts`'s raw one — so for it
   * `runCheck` validates against `additionalExitCodes` (falling back to
   * `exitCode` for every state that has none). Every OTHER file
   * (`drive-status.ts`'s own header, `SKILL.md`, `references/
   * terminal-states.md`) documents `drive-status.ts`'s own contract — for
   * those, `runCheck` is STRICT: only the bare `exitCode` is valid, so a
   * remapped state's PRIMARY cell must still carry `drive-status.ts`'s own
   * exit (an annotation naming the remap, like SKILL.md's own
   * `` 3 (`drive.ts`: 0) ``, does not change what the PRIMARY code must be —
   * `EXIT_CELL` reads only the primary code, never the annotation). Leaving
   * this false (the default) is what catches a corrupted `CONVERGED` row
   * whose primary cell was accidentally replaced by the bare remapped value
   * with the annotation dropped — the exact defect this field exists to
   * catch.
   */
  readonly documentsDriveTsRemap?: boolean;
}

/**
 * The prose restatements of the exit-code pairing, by row shape:
 * `drive-status.ts`'s doc-comment format, `SKILL.md`'s `| State | Exit | … |`
 * table and the others' `| Exit | State | … |`. `requiredIdentifiers` is the
 * pinned set `CorpusFile` explains, read back from this file's extractor run
 * against the real corpus, not hand-counted from the prose.
 */
export const CORPUS_FILES: readonly CorpusFile[] = [
  {
    path: "packages/harness/src/skills/drive-pr/drive-status.ts",
    role: "drive-status-header",
    minPairs: 14,
    requiredIdentifiers: [
      "ROUND_READY",
      "CONVERGED",
      "NOT_SETTLED",
      "PR_NOT_OPEN",
      "RETIRED",
      "REVIEWER_FAILED",
      "HITL_PARKED",
      "PR_CONFLICTING",
      "REVIEW_SKIPPED",
      "SESSION_LEASE_HELD",
      "DRIVE_HELD_BY_OTHER_WORKTREE",
      "INDETERMINATE",
      "UNSUPPORTED_CLI",
      "PASS_DEADLINE",
      "QUOTA_PARKED",
      "MAILBOX_STOPPED",
      "MAILBOX_PAUSE_TIMEOUT",
      "TAKEN_OVER",
    ],
  },
  {
    path: "plugin/skills/drive-pr/SKILL.md",
    role: "skill-md-table",
    heading: "## Terminal states",
    minPairs: 6,
    requiredIdentifiers: [
      "CONVERGED",
      "PR_NOT_OPEN",
      "HITL_PARKED",
      "PR_CONFLICTING",
      "REVIEW_SKIPPED",
      "PASS_DEADLINE",
      "QUOTA_PARKED",
      "MAILBOX_STOPPED",
      "MAILBOX_PAUSE_TIMEOUT",
      "TAKEN_OVER",
    ],
  }, // The same table with each state's meaning in full, one hop from SKILL.md.
  {
    path: "plugin/skills/drive-pr/references/states.md",
    role: "skill-md-table",
    heading: "## Terminal states",
    minPairs: 6,
    requiredIdentifiers: [
      "CONVERGED",
      "PR_NOT_OPEN",
      "HITL_PARKED",
      "PR_CONFLICTING",
      "REVIEW_SKIPPED",
      "PASS_DEADLINE",
      "QUOTA_PARKED",
      "MAILBOX_STOPPED",
      "MAILBOX_PAUSE_TIMEOUT",
      "TAKEN_OVER",
    ],
  },
];
