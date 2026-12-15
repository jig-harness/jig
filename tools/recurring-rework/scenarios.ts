/**
 * Demonstrations: synthetic evidence built to a known shape, deterministic,
 * and run through the same boundary check as a file. They show how the rules
 * behave; they observe no line. `Line` is the small builder the tests reuse.
 */
import { DAY, HOUR } from "./measures.ts";
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";

export type Raw = Record<string, unknown>;
type Tweak = (change: Raw, startedMs: number, j: number) => void;

const CUT = "2026-03-30T00:00:00Z";

/** A line of work in whole windows: `weeks` of them, the last ending at the cut. */
export class Line {
  readonly cut = parseMs(CUT);
  readonly changes: Raw[] = [];
  readonly owners: Record<string, string> = { api: "alice" };
  readonly decisions: Raw[] = [];
  readonly pending: Raw[] = [];
  readonly weeks: number;
  observedFrom: number;

  constructor(weeks: number) {
    this.weeks = weeks;
    this.observedFrom = this.weekStart(0);
  }
  weekStart(week: number): number {
    return this.cut - (this.weeks - week) * 7 * DAY;
  }
  /** `count` clean changes in a week, each ended a day after it started. */
  fill(
    week: number,
    count: number,
    tweak?: Tweak,
    scope = "api",
    workload = "feature",
  ): void {
    for (let j = 0; j < count; j++) {
      const s = this.weekStart(week) + 0.1 * DAY + j * 0.4 * DAY;
      const change: Raw = {
        id: `${workload === "feature" ? scope : `${scope}-${workload}`}-w${week}-${j}`,
        workload,
        scope,
        owner: j % 2 ? "bob" : "alice",
        started: isoFromMs(s),
        ended: isoFromMs(s + DAY),
        outcome: "merged",
        conflicts: [],
        rounds: 1,
        interventions: 0,
        review_requested_at: isoFromMs(s + 2 * HOUR),
        first_answer_at: isoFromMs(s + 4 * HOUR),
        edits: [],
      };
      tweak?.(change, s, j);
      this.changes.push(change);
    }
  }
  evidence(): Raw {
    return {
      schema: "recurring-rework-evidence/v1",
      observed: [{ from: isoFromMs(this.observedFrom), to: CUT }],
      cut: CUT,
      changes: this.changes,
      owners: this.owners,
      decisions: this.decisions,
      pending: this.pending,
    };
  }
}

/** The change started at hour `h` into its life met a conflict at `h` hours. */
export const conflictAt =
  (hours: number, cause?: string): Tweak =>
  (c, s) => {
    c.conflicts = [
      { at: isoFromMs(s + hours * HOUR), ...(cause ? { cause } : {}) },
    ];
  };
/** Make the first `n` changes of a week conflict while being worked. */
export const hot =
  (n: number, cause = "shared-counter"): Tweak =>
  (c, s, j) => {
    if (j < n) conflictAt(6, cause)(c, s, j);
  };
/** An edit to `path` an hour into the change. */
export const edit =
  (path: string, removed: string[], added: string[]): Tweak =>
  (c, s) => {
    c.edits = [
      ...((c.edits as Raw[]) ?? []),
      { path, at: isoFromMs(s + HOUR), removed, added },
    ];
  };
export const only =
  (index: number, tweak: Tweak): Tweak =>
  (c, s, j) => {
    if (j === index) tweak(c, s, j);
  };
export const both =
  (...tweaks: Tweak[]): Tweak =>
  (c, s, j) => {
    for (const t of tweaks) t(c, s, j);
  };

export const PATH = "src/router.ts";
export const STOP = "rework:cause:shared-counter";

/** Two baseline windows with one conflict in ten changes, then `rates` conflicts in ten per judged window. */
function conflicting(rates: number[], withQuiet = false): Line {
  const line = new Line(2 + rates.length);
  line.fill(0, 10, hot(1, "rebase"));
  line.fill(1, 10, hot(1, "rebase"));
  for (const [i, n] of rates.entries()) line.fill(2 + i, 10, hot(n));
  if (withQuiet) {
    line.owners.web = "bob";
    for (let w = 0; w < line.weeks; w++) line.fill(w, 10, undefined, "web");
  }
  return line;
}

function opposing(): Line {
  const line = new Line(6);
  line.fill(0, 10);
  line.fill(1, 10);
  line.fill(2, 10, only(0, edit(PATH, ["x1", "x2"], ["a1", "a2"])));
  line.fill(
    3,
    10,
    both(
      only(
        0,
        both(edit(PATH, ["a1", "a2"], ["x1", "x2"]), (c) => {
          c.owner = "bob";
        }),
      ),
      only(2, edit(PATH, ["x1", "x2"], ["a1", "a2"])),
    ),
  );
  line.fill(4, 10);
  line.fill(5, 10);
  return line;
}

function statedRevert(): Line {
  const line = new Line(6);
  line.fill(0, 10);
  line.fill(1, 10);
  for (const [week, old, now] of [
    [2, ["x1", "x2"], ["a1", "a2"]],
    [3, ["y1", "y2"], ["c1", "c2"]],
  ] as const) {
    const id = `api-w${week}-0`;
    line.fill(
      week,
      10,
      both(
        only(0, edit(PATH, [...old], [...now])),
        only(
          3,
          both(edit(PATH, [...now], [...old]), (c) => {
            c.owner = "bob";
            c.reverts = { change: id, reason: "the rename was wrong" };
          }),
        ),
      ),
    );
  }
  line.fill(4, 10);
  line.fill(5, 10);
  return line;
}

function overlapOnly(): Line {
  const line = new Line(6);
  for (let w = 0; w < 6; w++)
    line.fill(
      w,
      10,
      w >= 2 && w < 4
        ? both(
            only(0, edit("README.md", [], [`l${w}a`])),
            only(1, edit("README.md", [], [`l${w}b`])),
          )
        : undefined,
    );
  return line;
}

function backlog(): Line {
  const line = new Line(6);
  line.fill(0, 10);
  line.fill(1, 10);
  for (let w = 2; w < 6; w++)
    line.fill(w, 10, (c, s, j) => {
      c.first_answer_at = isoFromMs(s + 40 * HOUR);
      c.ended = isoFromMs(s + 50 * HOUR);
      if (j < 5) conflictAt(20)(c, s, j);
    });
  return line;
}

function mixShift(): Line {
  const line = new Line(4);
  for (let w = 0; w < 2; w++) {
    line.fill(w, 7, undefined, "api", "docs");
    line.fill(w, 3, hot(1, "rebase"));
  }
  for (let w = 2; w < 4; w++) {
    line.fill(w, 3, undefined, "api", "docs");
    line.fill(w, 7, hot(3, "rebase"));
  }
  return line;
}

function unavailable(): Line {
  const line = conflicting([5, 5, 0, 0]);
  for (const c of line.changes)
    if ((c.id as string).match(/-w[45]-/)) delete c.conflicts;
  return line;
}

function recovery(): Line {
  const line = conflicting([5, 5, 1, 1], true);
  line.decisions.push({
    finding: STOP,
    act: "stop",
    at: isoFromMs(line.weekStart(4) + HOUR),
    by: "alice",
    reason: "hold new pickups while the counter is moved",
  });
  return line;
}

function repair(): Line {
  const line = conflicting([5, 5, 0], true);
  line.fill(
    4,
    1,
    (c, s) => {
      c.id = "api-repair";
      c.repairs = STOP;
      c.rounds = 5;
      c.interventions = 1;
      c.conflicts = [{ at: isoFromMs(s + 6 * HOUR), cause: "shared-counter" }];
    },
    "api",
  );
  line.decisions.push({
    finding: STOP,
    act: "stop",
    at: isoFromMs(line.weekStart(4)),
    by: "alice",
    reason: "hold new pickups until the counter is moved",
  });
  line.pending.push(
    { id: "#201", scope: "api", kind: "pickup" },
    { id: "#202", scope: "api", kind: "pickup", repairs: STOP },
    { id: "PR 77", scope: "api", kind: "drive" },
    { id: "PR 78", scope: "api", kind: "conflict-repair" },
    { id: "PR 79", scope: "api", kind: "merge" },
    { id: "PR 80", scope: "api", kind: "follow-up" },
    { id: "#203", scope: "web", kind: "pickup" },
  );
  return line;
}

export const SCENARIOS: Record<string, { about: string; build: () => Line }> = {
  "opposing-edits": {
    about: "two owners undo each other's lines at one path",
    build: opposing,
  },
  "stated-revert": {
    about: "two reverts that say so, by a different owner each time",
    build: statedRevert,
  },
  "overlap-only": {
    about: "four changes touch one file and undo nothing",
    build: overlapOnly,
  },
  spike: {
    about: "one window of conflicts, then back to the baseline",
    build: () => conflicting([1, 5, 1, 1]),
  },
  sparse: {
    about: "judged windows with four changes each, all conflicted",
    build: () => {
      const l = new Line(6);
      l.fill(0, 10, hot(1, "rebase"));
      l.fill(1, 10, hot(1, "rebase"));
      for (let w = 2; w < 6; w++) l.fill(w, 4, hot(4));
      return l;
    },
  },
  sustained: {
    about: "half the changes conflict in every judged window",
    build: () => conflicting([5, 5, 5, 5], true),
  },
  recovery: {
    about: "two bad windows, two clear ones, with a person's stop in force",
    build: recovery,
  },
  unavailable: {
    about: "a warning, then windows whose conflicts were not collected",
    build: unavailable,
  },
  "mix-shift": {
    about: "more feature work and less docs work, with each workload unchanged",
    build: mixShift,
  },
  backlog: {
    about: "answers take 40 hours and conflicts arrive while waiting",
    build: backlog,
  },
  repair: {
    about: "a warning, its linked repair, a stop and pending work",
    build: repair,
  },
};
export const SCENARIO_NAMES = Object.keys(SCENARIOS);
