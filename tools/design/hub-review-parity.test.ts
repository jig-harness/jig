import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reviewProblems } from "./hub-parity/review.ts";
import {
  againstReference,
  loadReviewCases,
  parseReviewCase,
  runReviewCase,
} from "./hub-parity/review-cases.ts";
import { REVIEW_CONDITIONS } from "./hub-parity/review-conditions.ts";
import { FAULTS, type Fault } from "./hub-parity/review-faults.ts";
import { expand } from "./hub-parity/review-inventory.ts";
import { replayReview } from "./hub-parity/review-model.ts";
import type {
  Change,
  ReviewCase,
  Step,
  Write,
} from "./hub-parity/review-types.ts";

const CASES = resolve(import.meta.dir, "../../design/hub-parity/review-cases");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function copyCases(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-review-"));
  temps.push(dir);
  cpSync(CASES, dir, { recursive: true });
  return dir;
}

function caseOf(id: string): ReviewCase {
  const { case: c, problems } = parseReviewCase(
    readFileSync(join(CASES, `${id}.json`), "utf8"),
  );
  if (!c || problems.length > 0) throw new Error(problems.join("\n"));
  return c;
}

/** The step of a case at a second, to edit. */
function stepAt<K extends Step["do"]>(c: ReviewCase, kind: K, at: number) {
  const step = c.steps.find((s) => s.at === at);
  if (step?.do !== kind) throw new Error(`${c.id} has no ${kind} at ${at}s`);
  return step as Extract<Step, { do: K }>;
}

/** Adds an admitted resolve of a thread at a second, in step order. */
function insertWrite(c: ReviewCase, at: number, target: string) {
  const write: Write = { at, do: "write", kind: "resolve", target };
  const next = c.steps.findIndex((s) => s.at > at);
  c.steps.splice(next === -1 ? c.steps.length : next, 0, write);
  c.expect.admittedWrites.push(at);
}

/** Adds a thread to the end of the case's one-page inventory. */
function addThread(c: ReviewCase, thread: string) {
  c.inventory.findings.push(thread);
  c.inventory.pages = [c.inventory.findings.length];
}

const ids = readdirSync(CASES).map((file) => file.replace(/\.json$/, ""));

describe("review cases", () => {
  for (const id of ids)
    test(id, () => {
      expect(runReviewCase(caseOf(id))).toEqual([]);
    });

  test("the record shows every required condition", () => {
    expect(reviewProblems(CASES)).toEqual([]);
  });

  test("removing any case names the condition nothing shows any more", () => {
    const redundant = ids.filter((id) => {
      const dir = copyCases();
      rmSync(join(dir, `${id}.json`));
      return reviewProblems(dir).every(
        (p) => !p.startsWith("no passing review case shows: "),
      );
    });
    expect(redundant).toEqual([]);
  });
});

/** Each guard of the model, and one case that fails without it. */
const CAUGHT_BY: Record<Fault, string> = {
  "read-ignores-scope": "changed-grant",
  "read-ignores-grant": "changed-grant",
  "serve-changed-inventory": "edited-summary",
  "serve-expired": "stale-continuation",
  "serve-other-total": "stale-continuation",
  "serve-any-offset": "short-pages",
  "serve-over-limit": "past-walk-limit",
  "serve-repeated-identity": "repeated-identity",
  "sort-numerically": "mixed-page",
  "accept-truncated-page": "interrupted-read",
  "drop-summaries": "overflow",
  "trust-empty-threads": "unproved-empty",
  "keep-old-pages": "edited-summary",
  "reuse-spent-attempt": "finding-added-mid-round",
  "reuse-order-id": "next-page-guard",
  "next-page-skips-recheck": "next-page-evidence",
  "handoff-ignores-scope": "next-page-scope",
  "handoff-ignores-grant": "next-page-grant",
  "handoff-ignores-authority": "next-page-authority",
  "keep-attempt-across-authority": "changed-before-handoff",
  "handoff-ignores-head": "next-page-head",
  "handoff-ignores-base": "next-page-base",
  "handoff-ignores-policy": "next-page-policy",
  "handoff-ignores-evidence": "next-page-evidence",
  "advance-unsettled": "next-page-guard",
  "advance-unproposed": "lost-proposal",
  "repeat-page": "next-page-guard",
  "skip-page": "next-page-guard",
  "continue-failed-round": "worker-refused",
  "restart-with-open-launch": "worker-timeout",
  "inherit-attempt": "worker-timeout",
  "accept-truncated-reply": "lost-proposal",
  "accept-closed-attempt": "worker-timeout",
  "count-replay-twice": "lost-proposal",
  "accept-conflicting-retry": "conflicting-retry",
  "accept-invalid-frame": "summary-thread-reply",
  "accept-other-order": "misreported-binding",
  "accept-other-work": "misreported-binding",
  "accept-other-attempt": "misreported-binding",
  "accept-other-offset": "misreported-binding",
  "accept-other-total": "misreported-binding",
  "accept-other-inventory": "misreported-binding",
  "accept-stale-proposal": "stale-proposal",
  "accept-missing-outcome": "partial-proposal",
  "accept-extra-outcome": "outcome-outside-page",
  "accept-reordered-outcomes": "reordered-outcomes",
  "accept-outcome-revision": "outcome-revision",
  "accept-swapped-outcome": "swapped-outcome",
  "accept-any-summary": "summary-swapped",
  "allow-unassigned-reply": "unassigned-thread-reply",
  "reply-ignores-revision": "unassigned-thread-reply",
  "accept-partial-walk": "interrupted-between-pages",
  "complete-failed-round": "conflicting-retry",
  "ignore-open-launch": "next-page-guard",
  "write-ignores-scope": "revoked-scope",
  "write-ignores-grant": "obsolete-grant",
  "write-ignores-authority": "obsolete-authority",
  "write-ignores-head": "obsolete-head",
  "write-ignores-base": "obsolete-base",
  "write-ignores-policy": "obsolete-policy",
  "write-ignores-evidence": "obsolete-evidence",
  "thread-write-skips-completion": "interrupted-between-pages",
  "thread-write-skips-recheck": "obsolete-evidence",
  "write-to-any-target": "summary-only",
  "write-ignores-thread-revision": "mixed-page",
  "push-without-patch": "mixed-page",
  "push-earlier-patch": "reopened-thread",
  "reply-without-draft": "mixed-page",
  "merge-over-open-threads": "mixed-page",
  "merge-checks-last-page": "short-pages",
  "merge-trusts-old-resolution": "reopened-same-revision",
  "ignore-needs-human": "needs-human-thread",
  "accept-partial-result": "partial-review-result",
  "result-ignores-head": "superseded-review-result",
  "result-ignores-base": "superseded-review-result",
  "result-ignores-policy": "superseded-review-result",
  "result-ignores-profile": "superseded-reviewer-profile",
  "result-ignores-purpose": "other-review-purpose",
  "coverage-satisfies-review": "summary-only",
};

describe("review cases catch a candidate missing a guard", () => {
  for (const fault of FAULTS)
    test(`${CAUGHT_BY[fault]} fails with ${fault}`, () => {
      expect(runReviewCase(caseOf(CAUGHT_BY[fault]))).toEqual([]);
      expect(runReviewCase(caseOf(CAUGHT_BY[fault]), fault)).not.toEqual([]);
    });
});

/** A case that only resembles each condition, by the edit that makes it one. */
const NEAR_MISSES: [string, string, (c: ReviewCase) => void][] = [
  ...(
    [
      ["head", "headSha"],
      ["base", "baseSha"],
      ["policy", "policyRevision"],
    ] as const
  ).flatMap(([name, field]): [string, string, (c: ReviewCase) => void][] => [
    [
      `complete review result at a superseded ${name}`,
      "superseded-review-result",
      // Every result names the value in force.
      (c) => {
        for (const s of c.steps)
          if (s.do === "result")
            Object.assign(s, { [field]: c.binding[field] });
      },
    ],
    [
      `complete review result at a superseded ${name}`,
      "superseded-review-result",
      // Every result misses in a second way too.
      (c) => {
        for (const s of c.steps)
          if (s.do === "result") s.reviewerProfileRevision = 9;
      },
    ],
    [
      `obsolete ${name}`,
      `obsolete-${name}`,
      (c) => (stepAt(c, "change", 50).evidenceRevision = 83),
    ],
    [
      `obsolete ${name}`,
      `obsolete-${name}`,
      // The change repeats the value already in force.
      (c) =>
        Object.assign(stepAt(c, "change", 50), { [field]: c.binding[field] }),
    ],
  ]),
  [
    "partial review result at the current revision",
    "partial-review-result",
    (c) => (stepAt(c, "result", 40).headSha = "c".repeat(40)),
  ],
  [
    "complete review result for another purpose",
    "other-review-purpose",
    (c) => (stepAt(c, "result", 10).coverage = "partial"),
  ],
  [
    "thread reply to a summary",
    "summary-thread-reply",
    (c) => (stepAt(c, "propose", 20).replies = ["thread th-1@1"]),
  ],
  [
    "thread reply to a summary",
    "summary-thread-reply",
    (c) => delete stepAt(c, "propose", 20).replies,
  ],
  [
    "grant changed between pages",
    "changed-grant",
    (c) => (c.inventory.pages = [2]),
  ],
  [
    "grant changed between pages",
    "changed-grant",
    (c) => (stepAt(c, "change", 10).grantRevision = c.binding.grantRevision),
  ],
  [
    "overflow past two hundred threads",
    "overflow",
    (c) => (c.inventory.findings[1] = "thread 1000..1199@1"),
  ],
  [
    "facts changed before the first handoff",
    "changed-before-handoff",
    // Without a fresh read, an earlier change explains the later refusals.
    (c) => c.steps.splice(c.steps.indexOf(stepAt(c, "read", 40)), 1),
  ],
  [
    "facts changed before the first handoff",
    "changed-before-handoff",
    // Nothing is handed off between the fresh read and the restart.
    (c) => c.steps.splice(c.steps.indexOf(stepAt(c, "handoff", 203)), 1),
  ],
  [
    "facts changed before the first handoff",
    "changed-before-handoff",
    (c) => (stepAt(c, "read", 80).reply = "lost"),
  ],
  [
    "write under a new authority after a fresh read",
    "confirmed-empty",
    (c) => (stepAt(c, "read", 50).reply = "lost"),
  ],
  [
    "push on an earlier attempt's patch",
    "reopened-thread",
    (c) => (stepAt(c, "propose", 20).reply = "lost"),
  ],
  [
    "one identity at two revisions",
    "repeated-identity",
    (c) => (c.inventory.findings[2] = "review-body body-1/f-1@1"),
  ],
  [
    "merge held by a thread on a middle page",
    "short-pages",
    (c) => c.steps.splice(c.steps.indexOf(stepAt(c, "write", 180)), 1),
  ],
  [
    "reply no proposal drafted",
    "mixed-page",
    (c) => (stepAt(c, "propose", 20).replies = ["thread th-9@1"]),
  ],
  [
    "summaries answered in place of others",
    "summary-swapped",
    (c) =>
      (stepAt(c, "propose", 30).findings = [
        "review-body body-1/f-1@3",
        "thread th-1@1",
      ]),
  ],
  [
    "walk stopped between pages",
    "interrupted-between-pages",
    // A resolve of a thread nobody answered shows nothing about the round.
    (c) => (stepAt(c, "write", 46).target = "thread th-9@1"),
  ],
  [
    "resolved thread reopened at the same revision",
    "reopened-same-revision",
    // A new thread revision explains the refused merge on its own.
    (c) => (stepAt(c, "change", 60).findings = ["thread th-1@2"]),
  ],
  [
    "resolved thread reopened at the same revision",
    "reopened-same-revision",
    // Resolved again before the merge, the thread did not hold it.
    (c) => insertWrite(c, 115, "thread th-1@1"),
  ],
  [
    "resolved thread reopened at the same revision",
    "reopened-same-revision",
    // Another open thread explains the refused merge on its own.
    (c) => addThread(c, "thread th-2@1"),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // A refused later answer shows nothing about an accepted one.
    (c) => c.expect.refusals.push({ at: 160, code: "invalid-request" }),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // Another open thread explains the refused merges on its own.
    (c) => addThread(c, "thread th-2@1"),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // The later answer is to another thread, resolved and so not holding.
    (c) => {
      addThread(c, "thread th-2@1");
      insertWrite(c, 55, "thread th-2@1");
      const later = c.expect.assignments.find((a) => a.order === "o-3");
      if (later) later.offset = 1;
    },
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    (c) => (stepAt(c, "propose", 90).disposition = "deferred"),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // A lost reply never reached the hub, so nothing was left for a person.
    (c) => (stepAt(c, "propose", 90).reply = "lost"),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // Without an earlier resolution, the open thread alone holds the merge.
    (c) => c.steps.splice(c.steps.indexOf(stepAt(c, "write", 50)), 1),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // Moved evidence voids the earlier resolution, which explains the merge.
    (c) =>
      c.steps.splice(c.steps.indexOf(stepAt(c, "settle", 100)) + 1, 0, {
        at: 105,
        do: "change",
        evidenceRevision: 83,
        inventoryDigest: `sha256:${"3".repeat(64)}`,
      }),
  ],
  [
    "thread answered needs-human waits for a person",
    "needs-human-thread",
    // Another resolved thread left for a person holds the merge too.
    (c) => {
      addThread(c, "thread th-2@1");
      insertWrite(c, 55, "thread th-2@1");
      const awaiting = c.expect.assignments.find((a) => a.order === "o-2");
      if (awaiting) awaiting.count = 2;
    },
  ],
  [
    "merge refused until every thread is resolved",
    "mixed-page",
    (c) => c.steps.splice(c.steps.indexOf(stepAt(c, "result", 70)), 1),
  ],
];

describe("a condition needs its own evidence", () => {
  for (const [name, id, edit] of NEAR_MISSES)
    test(`${name}: ${id} changed by ${String(edit).replace(/\s+/g, " ")}`, () => {
      const c = caseOf(id);
      expect(REVIEW_CONDITIONS[name]?.(c)).toBe(true);
      edit(c);
      expect(REVIEW_CONDITIONS[name]?.(c)).toBe(false);
    });
});

describe("the judge", () => {
  test("a refused frame shows the one rule it broke", () => {
    const c = caseOf("summary-thread-reply");
    expect(replayReview(c).rejected).toEqual([
      "review.proposed: review-no-thread: A summary finding cannot authorize a thread reply",
    ]);
    c.expect.refusals = [];
    expect(runReviewCase(c).join("\n")).toContain(
      "refused as invalid-request: review.proposed: review-no-thread",
    );
  });

  test("a walk of exactly the limit is read", () => {
    const c = caseOf("past-walk-limit");
    c.inventory.findings.pop();
    c.inventory.pages.pop();
    c.steps = c.steps.slice(0, 2);
    const run = replayReview(c);
    expect(run.refusals).toEqual([]);
    expect(run.assignments).toEqual([
      { order: "o-1", attempt: 1, offset: 0, count: 200 },
    ]);
  });

  test("an expired inventory is served again after a read from zero", () => {
    const c = caseOf("stale-continuation");
    c.steps = [
      { at: 0, do: "read" },
      { at: 10, do: "change", expired: true },
      { at: 20, do: "read", offset: 1 },
      { at: 30, do: "read" },
      { at: 40, do: "read", offset: 1 },
    ];
    expect(replayReview(c).refusals).toEqual([{ at: 20, code: "not-found" }]);
  });

  test("an attempt number that does not move on is a defect of the case", () => {
    const c = caseOf("reopened-thread");
    stepAt(c, "restart", 80).attempt = 1;
    expect(runReviewCase(c)).toContain("attempt 1 does not follow");
  });

  test("a retry that resends a lost needs-human answer leaves the thread for a person", () => {
    const c = caseOf("needs-human-thread");
    const lost = stepAt(c, "propose", 90);
    lost.reply = "lost";
    c.steps.splice(c.steps.indexOf(lost) + 1, 0, {
      at: 95,
      do: "propose",
      order: "o-2",
    });
    expect(runReviewCase(c)).toEqual([]);
    expect(
      REVIEW_CONDITIONS["thread answered needs-human waits for a person"]?.(c),
    ).toBe(true);
  });

  test("a refusal for an order never handed off is a defect of the case", () => {
    const c = caseOf("worker-refused");
    stepAt(c, "refuse", 30).order = "o-9";
    expect(runReviewCase(c)).toContain("no launch was handed o-9");
  });

  test("a paged read with nothing to continue is a defect of the case", () => {
    const c = caseOf("reopened-thread");
    c.steps = [{ at: 0, do: "read", offset: 1 }];
    expect(replayReview(c).defects).toContain(
      "the read at 0s names no inventory and total to continue",
    );
  });

  test("a read request the model builds is held to its schema", () => {
    const c = caseOf("reopened-thread");
    c.steps = [{ at: 0, do: "read", offset: 1, digest: "sha256:x", total: 2 }];
    expect(replayReview(c).defects.join("\n")).toContain("world.read: ");
  });

  test("a walked inventory the case holds no reading of fails loudly", () => {
    const c = caseOf("reopened-thread");
    const run = replayReview(c);
    expect(againstReference(c, run)).toEqual([]);
    const unknown = `sha256:${"9".repeat(64)}`;
    expect(againstReference(c, { ...run, walked: unknown })).toEqual([
      `the walked inventory ${unknown} is none the case holds`,
    ]);
    expect(
      againstReference(c, {
        ...run,
        walked: null,
        findings: [],
        assignments: [],
        covered: false,
      }),
    ).toEqual([]);
  });

  test("a wrong expectation fails, whatever the model does", () => {
    const c = caseOf("overflow");
    c.expect.findings = ["thread 1000..1204@1", "review-body body-1/f-1@3"];
    expect(runReviewCase(c).join("\n")).toContain("expected findings");
  });

  test("the complete reading catches a loss the expectation repeats", () => {
    const c = caseOf("interrupted-between-pages");
    c.expect.covered = true;
    expect(runReviewCase(c, "accept-partial-walk")).toContain(
      "summary-comment c-1/f-1@1 is lost",
    );
  });

  test("the complete reading catches a duplicate the expectation repeats", () => {
    const c = caseOf("lost-proposal");
    c.expect.findings.splice(2, 0, "thread th-1@1", "thread th-2@1");
    expect(runReviewCase(c, "count-replay-twice")).toContain(
      "a finding is duplicated",
    );
  });
});

describe("review case format", () => {
  const problems = (edit: (c: ReviewCase) => void) => {
    const c = caseOf("edited-summary");
    edit(c);
    return parseReviewCase(JSON.stringify(c)).problems;
  };

  test("every recorded case is well formed", () => {
    for (const [id, loaded] of loadReviewCases(CASES))
      expect([id, loaded.problems]).toEqual([id, []]);
  });

  test("an unknown field, step or refusal is refused", () => {
    expect(
      problems((c) => Object.assign(c.steps[0] ?? {}, { launch: true })),
    ).toContain("unknown read field launch");
    expect(
      problems((c) => c.expect.refusals.push({ at: 20, code: "too-old" })),
    ).toContain("unknown refusal too-old");
  });

  test("a mistyped finding is refused wherever a step names one", () => {
    const bad = "thread th 1";
    const found = problems((c) => {
      stepAt(c, "propose", 60).findings = ["thread th-1@1", bad];
      stepAt(c, "propose", 110).replies = [bad];
    });
    expect(found.filter((p) => p === `"${bad}" names no finding`)).toHaveLength(
      2,
    );
    expect(() => expand([bad])).toThrow("names no finding");
  });

  test("a thread write names one finding, and no other write does", () => {
    const write = (edit: Partial<Write>) =>
      problems((c) => Object.assign(stepAt(c, "write", 130), edit));
    expect(write({ kind: "reply" })).toEqual(["reply needs target"]);
    expect(write({ kind: "resolve" })).toEqual(["resolve needs target"]);
    expect(write({ kind: "resolve", target: "th-1" })).toEqual([
      '"th-1" names no single finding',
    ]);
    expect(write({ kind: "reply", target: "thread 1..2@1" })).toEqual([
      '"thread 1..2@1" names no single finding',
    ]);
    expect(write({ target: "thread th-1@1" })).toEqual([
      "push takes no target",
    ]);
  });

  test("a value outside its list is refused", () => {
    for (const [at, field, value, problem] of [
      [0, "reply", "delayed", "read reply cannot be delayed"],
      [0, "projection", "ci", "read projection cannot be ci"],
      [60, "disposition", "done", "propose disposition cannot be done"],
      [60, "reply", "late", "propose reply cannot be late"],
      [130, "kind", "label", "write kind cannot be label"],
    ] as const)
      expect(
        problems((c) =>
          Object.assign(c.steps.find((s) => s.at === at) ?? {}, {
            [field]: value,
          }),
        ),
      ).toEqual([problem]);
    const partial = caseOf("partial-review-result");
    Object.assign(stepAt(partial, "result", 40), { coverage: "full" });
    expect(parseReviewCase(JSON.stringify(partial)).problems).toEqual([
      "result coverage cannot be full",
    ]);
  });

  test("an unknown echoed field is refused", () => {
    expect(
      problems((c) =>
        Object.assign(stepAt(c, "propose", 60), { echo: { head: "x" } }),
      ),
    ).toEqual(["unknown echo field head"]);
  });

  test("a scope change needs a new digest", () => {
    const c = caseOf("revoked-scope");
    delete (stepAt(c, "change", 50) as Change).inventoryDigest;
    expect(parseReviewCase(JSON.stringify(c)).problems).toEqual([
      "change at 50s keeps the digest of another inventory",
    ]);
  });

  test("a change cannot repeat the digest in force", () => {
    const c = caseOf("revoked-scope");
    (stepAt(c, "change", 50) as Change).inventoryDigest =
      c.binding.inventoryDigest;
    expect(parseReviewCase(JSON.stringify(c)).problems).toEqual([
      "change at 50s repeats the digest in force",
    ]);
  });

  test("a change cannot return to an earlier digest", () => {
    const c = caseOf("changed-grant");
    (stepAt(c, "change", 50) as Change).inventoryDigest =
      c.binding.inventoryDigest;
    expect(parseReviewCase(JSON.stringify(c)).problems).toEqual([
      "change at 50s reuses an earlier digest",
    ]);
  });

  test("a change only moves the evidence revision forward", () => {
    const c = caseOf("reopened-same-revision");
    stepAt(c, "change", 60).evidenceRevision = c.binding.evidenceRevision;
    expect(parseReviewCase(JSON.stringify(c)).problems).toEqual([
      "change at 60s does not move the evidence revision forward",
    ]);
  });

  test("a changed source needs a new digest and evidence revision", () => {
    const found = problems((c) => {
      for (const s of c.steps)
        if (s.do === "change") {
          delete s.inventoryDigest;
          delete s.evidenceRevision;
        }
    });
    expect(found).toContain(
      "change at 10s keeps the digest of another inventory",
    );
    expect(found).toContain(
      "change at 10s edits findings without a new evidenceRevision",
    );
  });

  test("pages must hold exactly the findings listed", () => {
    expect(problems((c) => (c.inventory.pages = [2]))).toContain(
      "pages hold 2 of 3 findings",
    );
    expect(
      problems((c) => (c.inventory.findings = ["thread 9..11@1"])),
    ).toContain('"thread 9..11@1" names no finding');
  });
});
