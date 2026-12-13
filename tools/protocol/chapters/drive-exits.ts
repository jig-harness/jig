/**
 * The chapter on the drive's end states and exit codes, generated from
 * drive-pr's terminal-state table (`TERMINAL_STATES`) and the exits
 * `drive.ts` ends with (`DRIVE_EXIT`).
 *
 * Sections cover the states and exits of `drive-status.ts` and `drive.ts`,
 * which share one numbering, and the exits the drive's helper scripts take
 * from that numbering, so that no code looks free while it is in use.
 */
import {
  DRIVE_EXIT,
  type DriveExitName,
  type DriveExitReport,
  TERMINAL_STATES,
  type TerminalStateCategory,
  type TerminalStateEntry,
} from "../../../plugin/skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { checkHeldPhrases } from "../held.ts";
import { checkDriveExitChapter } from "../drive-exit-gate.ts";
import type { Chapter, DataValue, FieldSpec } from "../chapter.ts";
import { code, flag, table } from "../markdown.ts";

const SOURCE_FILE =
  "plugin/skills/drive-pr/scripts/lib/status/terminal-states.ts";

/** The order of kinds among values that share a code. */
const KIND_ORDER: readonly TerminalStateCategory[] = [
  "state",
  "class-label",
  "tombstone",
  "driver-only",
  "helper",
];

/**
 * The round gate's go-ahead: `drive.ts` answers it by running a pass, so it
 * is never a code `drive.ts` ends with. Every other state `drive-status.ts`
 * reports, `drive.ts` ends with as it is, `CONVERGED` remapped.
 */
const GO_AHEAD = "ROUND_READY";

/** Entries of `TERMINAL_STATES` this chapter leaves out: none. */
const EXCLUDED: readonly string[] = [];

interface Row {
  readonly name: string;
  readonly entry: TerminalStateEntry;
  readonly driveStatusExit: number | null;
  readonly driveExit: number | null;
}

const isDriveExitName = (name: string): name is DriveExitName =>
  Object.hasOwn(DRIVE_EXIT, name);

/** The code `drive.ts` ends with for an entry, or null when it never does. */
function driveExitOf(name: string, entry: TerminalStateEntry): number | null {
  if (isDriveExitName(name)) return DRIVE_EXIT[name];
  if (entry.category !== "state" || name === GO_AHEAD) return null;
  return entry.additionalExitCodes?.[0] ?? entry.exitCode;
}

/** The code `drive-status.ts` exits with for an entry, or null when it reports no such state (a startup refusal that names no state is not one). */
function driveStatusExitOf(entry: TerminalStateEntry): number | null {
  return entry.category === "driver-only" ||
    entry.category === "helper" ||
    entry.category === "tombstone"
    ? null
    : entry.exitCode;
}

/** Every entry of the table, by code, then kind, then the table's own order. */
function rows(): Row[] {
  const all: Row[] = [];
  for (const [name, entry] of Object.entries(TERMINAL_STATES)) {
    if (entry === undefined || EXCLUDED.includes(name)) continue;
    all.push({
      name,
      entry,
      driveStatusExit: driveStatusExitOf(entry),
      driveExit: driveExitOf(name, entry),
    });
  }
  const order = (r: Row) => KIND_ORDER.indexOf(r.entry.category);
  return all
    .map((row, index) => ({ row, index }))
    .sort(
      (a, b) =>
        a.row.entry.exitCode - b.row.entry.exitCode ||
        order(a.row) - order(b.row) ||
        a.index - b.index,
    )
    .map(({ row }) => row);
}

const driveRows = () => rows().filter((r) => r.entry.category !== "helper");
const reportRows = () => rows().filter((r) => r.entry.report !== undefined);
const helperRows = () => rows().filter((r) => r.entry.category === "helper");

function driveTable(): string {
  return table(
    [
      "State",
      "Kind",
      "`drive-status.ts` exits",
      "`drive.ts` exits",
      "Ends the drive",
      "Meaning",
    ],
    driveRows().map((r) => [
      `\`${r.name}\``,
      r.entry.category,
      code(r.driveStatusExit),
      code(r.driveExit),
      flag(r.entry.terminal),
      r.entry.meaning,
    ]),
  );
}

function helperTable(): string {
  return table(
    ["State", "Kind", "Exit", "Exited by", "Ends the drive", "Meaning"],
    helperRows().map((r) => [
      `\`${r.name}\``,
      r.entry.category,
      code(r.entry.exitCode),
      r.entry.emittedBy,
      flag(r.entry.terminal),
      r.entry.meaning,
    ]),
  );
}

/** What the closing report `drive.ts` writes at its stop says for each of its exits. */
function reportTable(): string {
  return table(
    [
      "State",
      "`drive.ts` exits",
      "The stop's text",
      "`cause`",
      "Next: owner",
      "Next: act",
      "Next: step",
    ],
    reportRows().map((r) => {
      const report = r.entry.report as DriveExitReport;
      return [
        `\`${r.name}\``,
        code(r.driveExit),
        report.stop,
        report.cause === undefined ? "—" : `\`${report.cause}\``,
        `\`${report.next.owner}\``,
        report.next.act === undefined ? "—" : `\`${report.next.act}\``,
        report.next.step,
      ];
    }),
  );
}

/** A value's closing-report fields, for an entry `drive.ts` ends with. */
function reportValues(entry: TerminalStateEntry): Record<string, string> {
  const report = entry.report;
  if (report === undefined) return {};
  return {
    stop: report.stop,
    ...(report.cause === undefined ? {} : { cause: report.cause }),
    nextOwner: report.next.owner,
    ...(report.next.act === undefined ? {} : { nextAct: report.next.act }),
    nextStep: report.next.step,
  };
}

const FIELDS: Readonly<Record<string, FieldSpec>> = {
  name: {
    type: "string",
    nullable: false,
    required: true,
    identifies: true,
    description:
      "The state's name as a drive-status.ts --json report's state field carries it, or the name of a class of states, a withdrawn code or an exit with no report.",
  },
  kind: {
    type: "string",
    nullable: false,
    required: true,
    identifies: false,
    description:
      "state, class-label, tombstone, driver-only or helper, as the code names its categories.",
  },
  exit: {
    type: "integer",
    nullable: false,
    required: true,
    identifies: true,
    description: "The code this entry holds in the drive's numbering.",
  },
  driveStatusExit: {
    type: "integer",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "The code drive-status.ts exits with when it reports this state; null when it reports no such state. A class label (NOT_SETTLED) is never itself reported: its row holds the exit its member states share. A startup refusal that names no state (UNSUPPORTED_CLI's exit 2 from drive-status.ts) is not a report, so it stays null. Not part of identity: a withdrawn code keeps its row with this null.",
  },
  driveExit: {
    type: "integer",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "The code drive.ts ends with for it; null when drive.ts never does.",
  },
  endsDrive: {
    type: "boolean",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "Whether it ends the drive without the caller re-arming it on its own; null for a withdrawn code.",
  },
  meaning: {
    type: "string",
    nullable: false,
    required: true,
    identifies: false,
    description:
      "What it means to a reader that branches on it, and what that reader does next.",
  },
  stop: {
    type: "string",
    nullable: false,
    required: false,
    identifies: false,
    comparedAs: "prose",
    description:
      "For a state drive.ts ends with: the stop in one phrase, as its closing report's concluded field opens with it after the pull request's name.",
  },
  cause: {
    type: "string",
    nullable: false,
    required: false,
    identifies: false,
    description:
      "For a state drive.ts ends with short of its goal: the closing report's cause, one of the closed list of causes.",
  },
  nextOwner: {
    type: "string",
    nullable: false,
    required: false,
    identifies: false,
    description:
      "For a state drive.ts ends with: who takes the next step its closing report suggests, line, person or none.",
  },
  nextAct: {
    type: "string",
    nullable: false,
    required: false,
    identifies: false,
    description:
      "When the next step is a person's: what the person does, one of Merge, Decide, Authorize, Reply, Do or Investigate.",
  },
  nextStep: {
    type: "string",
    nullable: false,
    required: false,
    identifies: false,
    comparedAs: "prose",
    description:
      "For a state drive.ts ends with: the next step its closing report suggests.",
  },
};

export const DRIVE_EXITS: Chapter = {
  id: "drive-exits",
  title: "Drive end states and exit codes",
  summary:
    "How a drive, or one round of it, ended: each state and the exit code `drive-status.ts` and `drive.ts` report it with.",
  version: 2,
  status: "stable",
  planItems: [],
  module: "tools/protocol/chapters/drive-exits.ts",
  sections: [
    {
      source: `${SOURCE_FILE}#TERMINAL_STATES,DRIVE_EXIT`,
      render: driveTable,
    },
    { source: `${SOURCE_FILE}#TERMINAL_STATES`, render: helperTable },
    {
      source: `${SOURCE_FILE}#TERMINAL_STATES.report`,
      render: reportTable,
    },
  ],
  fields: FIELDS,
  values: (): DataValue[] =>
    rows().map((r) => ({
      name: r.name,
      kind: r.entry.category,
      exit: r.entry.exitCode,
      driveStatusExit: r.driveStatusExit,
      driveExit: r.driveExit,
      endsDrive: r.entry.terminal,
      meaning: r.entry.meaning,
      ...reportValues(r.entry),
    })),
  takes: () => rows().map((r) => `${SOURCE_FILE}#TERMINAL_STATES.${r.name}`),
  excluded: EXCLUDED,
  check: (root) => [
    ...checkDriveExitChapter(root),
    ...checkDriveExitPhrases(root),
  ],
};

/** The operational copies outside the terminal-state table and its parser. */
export function checkDriveExitPhrases(root: string) {
  return checkHeldPhrases(root, "drive-exits", [
    {
      file: "plugin/skills/do-item/SKILL.md",
      text: `Exit \`${DRIVE_EXIT.SINGLE_INSTANCE_LOCK}\` on the **per-PR** lock`,
      section: "### Step 4a: Standard start (no sub-issues)",
    },
    {
      file: "plugin/skills/do-item/SKILL.md",
      text: `Exit \`${DRIVE_EXIT.SINGLE_INSTANCE_LOCK}\` on the **worktree** lock`,
      section: "### Step 4a: Standard start (no sub-issues)",
    },
    {
      file: "plugin/skills/do-item/SKILL.md",
      text: `Exit \`${DRIVE_EXIT.CONVERGED}\` → the drive already reached a terminal state`,
      section: "### Step 4a: Standard start (no sub-issues)",
    },
    ...(
      [
        [
          `exit \`${DRIVE_EXIT.SINGLE_INSTANCE_LOCK}\` (single-instance lock)`,
          "### Arm",
        ],
        [
          `Proceed only on exit \`${TERMINAL_STATES.ROUND_READY?.exitCode}\`. Anything else is the answer for *this* gate's own`,
          "### 1. Gate",
        ],
        [
          `For a driver pass carrying a \`WORKTREE_UNCLEAN\` notice, exit \`${TERMINAL_STATES.CONVERGED?.exitCode}\``,
          "### 1. Gate",
        ],
        [
          `**exit \`${DRIVE_EXIT.QUOTA_PARKED}\`,\n  QUOTA_PARKED**`,
          "## Session-budget honesty",
          "references/session.md",
        ],
        [
          `\`drive.ts\` refuses that re-arm itself (exit \`${DRIVE_EXIT.QUOTA_PARKED}\`)`,
          "## Session-budget honesty",
          "references/session.md",
        ],
        [
          `exit \`${DRIVE_EXIT.CONVERGED}\` inside the window → the drive already reached a terminal state`,
          "### Arm",
        ],
        [
          `| \`${TERMINAL_STATES.SESSION_LEASE_HELD?.exitCode}\` | Another live **session in your tree** holds the drive lease`,
          "### 6. Commit, then finish the round with *one* command",
          "references/round-validate.md",
        ],
        [
          `| \`${TERMINAL_STATES.DRIVE_HELD_BY_OTHER_WORKTREE?.exitCode}\` | Another live **working tree** is driving this PR`,
          "### 6. Commit, then finish the round with *one* command",
          "references/round-validate.md",
        ],
        [
          `| \`${TERMINAL_STATES.SESSION_LEASE_HELD?.exitCode}\` | Another live session holds this working tree's tree lease`,
          "### 5. Sync the base, then validate the cumulative tree — every round",
          "references/round-validate.md",
        ],
        [
          `also refuses (exit \`${TERMINAL_STATES.PUSH_HELD?.exitCode}\`) while a mailbox \`hold-push\` directive`,
          "## Guardrails",
          "references/guardrails.md",
        ],
      ] as const
    ).map((entry: readonly string[]) => {
      // The third field names the reference a phrase's section lives in.
      const [text = "", section = "", file = "SKILL.md"] = entry;
      return { file: `plugin/skills/drive-pr/${file}`, text, section };
    }),
  ]);
}
