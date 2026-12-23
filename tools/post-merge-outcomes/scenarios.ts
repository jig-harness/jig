/**
 * Demonstrations: synthetic histories built to a known shape. They show how
 * the rules behave and observe no repository. `Line` is the small builder the
 * tests reuse.
 */
import { createHash } from "node:crypto";
import { parseMs } from "../../plugin/shared/time.ts";
import { DAY } from "./analysis.ts";
import { edit, type Change, type ChangeEdit, type History } from "./model.ts";

const CUT = "2026-06-01T00:00:00Z";

function shaFor(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

export class Line {
  readonly cut = parseMs(CUT);
  readonly changes: Change[] = [];
  at(daysBeforeCut: number): number {
    return this.cut - daysBeforeCut * DAY;
  }
  add(change: Change): Change {
    this.changes.push(change);
    return change;
  }
  history(repository = "example/app"): History {
    return {
      repository,
      branch: "main",
      cut: this.cut,
      changes: [...this.changes].sort((a, b) => a.mergedAt - b.mergedAt),
    };
  }
}

export interface AddedOptions {
  mapping?: Change["mapping"];
  commitType?: string;
  subject?: string;
  path?: string;
  removed?: string[];
  edits?: ChangeEdit[];
  reverts?: string;
  repairs?: string;
  plannedFollowUp?: string;
  mechanical?: boolean;
  attributes?: Change["attributes"];
}

/** A merged change that adds `added` lines at `path` (removing `removed`). */
export function added(
  line: Line,
  id: string,
  daysBeforeCut: number,
  lines: string[],
  options: AddedOptions = {},
): Change {
  return line.add({
    id,
    mergeCommit: shaFor(id),
    commits: [shaFor(id)],
    mergedAt: line.at(daysBeforeCut),
    author: "alice",
    mapping: options.mapping ?? "squash",
    subject: options.subject ?? `feat: ${id}`,
    commitType: options.commitType ?? "feat",
    edits: options.edits ?? [
      edit(options.path ?? "src/a.ts", options.removed ?? [], lines),
    ],
    ...(options.reverts ? { reverts: options.reverts } : {}),
    ...(options.repairs ? { repairs: options.repairs } : {}),
    ...(options.plannedFollowUp
      ? { plannedFollowUp: options.plannedFollowUp }
      : {}),
    ...(options.mechanical !== undefined
      ? { mechanical: options.mechanical }
      : {}),
    ...(options.attributes ? { attributes: options.attributes } : {}),
  });
}

function numbered(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);
}

function candidateScenario(mapping: Change["mapping"]): () => Line {
  return () => {
    const line = new Line();
    added(line, "pr#1", 60, numbered("base", 20), {
      mapping: "squash",
      attributes: { kindOfWork: "feature", reviewRounds: 1 },
    });
    added(line, "pr#2", 50, numbered("new", 2), {
      mapping,
      commitType: "fix",
      subject: "fix: correct the base lines",
      removed: numbered("base", 10),
    });
    return line;
  };
}

function statedRevert(): Line {
  const line = new Line();
  const base = added(line, "pr#1", 60, numbered("base", 20));
  added(line, "pr#2", 50, numbered("restored", 20), {
    commitType: "revert",
    subject: `Revert "feat: pr#1"`,
    removed: numbered("base", 20),
    reverts: base.mergeCommit,
  });
  return line;
}

function statedRepair(): Line {
  const line = new Line();
  added(line, "pr#1", 60, numbered("base", 20));
  added(line, "pr#2", 50, numbered("new", 2), {
    commitType: "fix",
    subject: "fix: repair the defect from pr#1",
    removed: numbered("base", 10),
    repairs: "pr#1",
  });
  return line;
}

function overlapUnder(): Line {
  const line = new Line();
  added(line, "pr#1", 60, numbered("base", 20));
  added(line, "pr#2", 50, numbered("new", 1), {
    commitType: "fix",
    subject: "fix: touch two lines",
    removed: numbered("base", 2),
  });
  return line;
}

function plannedFollowUp(): Line {
  const line = new Line();
  added(line, "pr#1", 60, numbered("base", 20));
  added(line, "pr#2", 50, numbered("new", 2), {
    commitType: "fix",
    subject: "fix: settle the deferred finding",
    removed: numbered("base", 10),
    plannedFollowUp: "pr#1",
  });
  return line;
}

function mechanicalRegeneration(): Line {
  const line = new Line();
  added(line, "pr#1", 60, numbered("base", 20));
  added(line, "pr#2", 50, numbered("new", 2), {
    commitType: "fix",
    subject: "fix: regenerate parser tables",
    removed: numbered("base", 10),
  });
  return line;
}

function openWindow(): Line {
  const line = new Line();
  added(line, "pr#1", 3, numbered("base", 20));
  return line;
}

function missingAttribute(): Line {
  const line = new Line();
  added(line, "pr#1", 60, numbered("base", 5), {
    attributes: { kindOfWork: "feature" },
  });
  added(line, "pr#2", 60, numbered("other", 5));
  added(line, "pr#3", 50, numbered("new", 1), {
    commitType: "fix",
    subject: "fix: touch the change with no attribute",
    removed: ["other-1", "other-2", "other-3"],
  });
  return line;
}

function auditScenario(): Line {
  const line = new Line();
  added(line, "pr#1", 60, numbered("base", 20));
  added(line, "pr#2", 55, numbered("new", 1), {
    commitType: "fix",
    subject: "fix: flagged candidate",
    removed: numbered("base", 10),
  });
  added(line, "pr#3", 54, numbered("new", 1), {
    commitType: "fix",
    subject: "fix: loose candidate",
    removed: ["base-11", "base-12"],
  });
  added(line, "pr#4", 53, numbered("unrelated", 2), {
    commitType: "fix",
    subject: "fix: unrelated control",
    path: "src/other.ts",
  });
  return line;
}

export const SCENARIOS: Record<string, { about: string; build: () => Line }> = {
  "stated-revert": {
    about: "a later change that says it reverts the base change",
    build: statedRevert,
  },
  "stated-repair": {
    about: "a later change that names the base change as the defect's origin",
    build: statedRepair,
  },
  "candidate-repair": {
    about:
      "a repair-type change that removes half the base change's lines within 14 days",
    build: candidateScenario("squash"),
  },
  "overlap-under": {
    about:
      "a repair-type change that removes only two lines, under the thresholds",
    build: overlapUnder,
  },
  "planned-follow-up": {
    about: "a repair-type change that settles a deferred review finding",
    build: plannedFollowUp,
  },
  "mechanical-regeneration": {
    about: "a mechanical regeneration that rewrites the base change's lines",
    build: mechanicalRegeneration,
  },
  "open-window": {
    about: "a change whose 28-day window is still open at the cut",
    build: openWindow,
  },
  "missing-attribute": {
    about: "one change with no kind of work attribute and one with it",
    build: missingAttribute,
  },
  "mapping-squash": {
    about: "a candidate repair mapped from a squash merge",
    build: candidateScenario("squash"),
  },
  "mapping-merge": {
    about: "a candidate repair mapped from a merge commit",
    build: candidateScenario("merge"),
  },
  "mapping-rebase": {
    about: "a candidate repair mapped from a rebase merge",
    build: candidateScenario("rebase"),
  },
  audit: {
    about:
      "flagged, loosely flagged and unflagged control pairs for the audit sheet",
    build: auditScenario,
  },
};

export const SCENARIO_NAMES = Object.keys(SCENARIOS);
