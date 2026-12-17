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
  loadReviewCases,
  parseReviewCase,
  runReviewCase,
} from "./hub-parity/review-cases.ts";
import { FAULTS, type Fault } from "./hub-parity/review-faults.ts";
import type { ReviewCase } from "./hub-parity/review-types.ts";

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
  "serve-any-offset": "short-pages",
  "serve-over-limit": "past-walk-limit",
  "sort-numerically": "mixed-page",
  "accept-truncated-page": "interrupted-read",
  "drop-summaries": "overflow",
  "trust-empty-threads": "unproved-empty",
  "keep-old-pages": "edited-summary",
  "reuse-spent-attempt": "finding-added-mid-round",
  "handoff-skips-recheck": "finding-added-mid-round",
  "skip-next-page-guard": "next-page-guard",
  "continue-failed-round": "worker-refused",
  "restart-with-open-launch": "worker-timeout",
  "inherit-attempt": "worker-timeout",
  "accept-truncated-reply": "lost-proposal",
  "accept-closed-attempt": "worker-timeout",
  "count-replay-twice": "lost-proposal",
  "accept-conflicting-retry": "conflicting-retry",
  "accept-invalid-frame": "summary-thread-reply",
  "accept-stale-proposal": "stale-proposal",
  "accept-partial-page": "partial-proposal",
  "allow-unassigned-reply": "unassigned-thread-reply",
  "accept-partial-walk": "interrupted-between-pages",
  "ignore-open-launch": "next-page-guard",
  "ignore-scope": "revoked-scope",
  "ignore-grant": "obsolete-grant",
  "ignore-authority": "obsolete-authority",
  "ignore-head": "obsolete-head",
  "ignore-base": "obsolete-base",
  "ignore-policy": "obsolete-policy",
  "ignore-evidence": "obsolete-evidence",
  "write-skips-recheck": "obsolete-evidence",
  "write-to-summary": "summary-only",
  "accept-partial-result": "partial-review-result",
  "result-ignores-head": "obsolete-head",
  "result-ignores-base": "obsolete-base",
  "result-ignores-policy": "obsolete-policy",
  "result-ignores-profile": "superseded-reviewer-profile",
  "coverage-satisfies-review": "summary-only",
};

describe("review cases catch a candidate missing a guard", () => {
  for (const fault of FAULTS)
    test(`${CAUGHT_BY[fault]} fails with ${fault}`, () => {
      expect(runReviewCase(caseOf(CAUGHT_BY[fault]))).toEqual([]);
      expect(runReviewCase(caseOf(CAUGHT_BY[fault]), fault)).not.toEqual([]);
    });
});

describe("the judge", () => {
  test("a wrong expectation fails, whatever the model does", () => {
    const c = caseOf("overflow");
    c.expect.findings = ["thread 1000..1199@1", "review-body body-1/f-1@3"];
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
