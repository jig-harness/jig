/**
 * The `review` mode's library in process: the report's lines, the host's
 * policy, the epics file and a submission's checks.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRanking } from "../../../dispatch/lib/allocation-store.ts";
import { DEFAULT_REVIEW_POLICY } from "../../../dispatch/lib/progress-review-config.ts";
import { closeStateDb, stateDb } from "../../../dispatch/lib/state.ts";
import { rank } from "../../../shared/priorities/ranker.ts";
import { input, item } from "../../../shared/__tests__/priorities-fixtures.ts";
import { reviewCommand, reviewOnDemand } from "../scripts/lib/review.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "jig-review-lib-"));
  dirs.push(dir);
  const db = stateDb(dir);
  const ranked = input({
    snapshot: {
      readAt: "2026-11-17T06:00:00.000Z",
      items: [item("#101", { priority: 1 }), item("#102")],
    },
  });
  saveRanking(db, "acme/widgets", ranked, rank(ranked), {}, 1);
  return { db, dir };
}

function captured(run: () => number): { code: number; out: string } {
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const code = run();
    return { code, out: log.mock.calls.map((c) => String(c[0])).join("\n") };
  } finally {
    log.mockRestore();
  }
}

describe("review on demand, in process", () => {
  test("names each input and the epics reading a file supplies", () => {
    const { db, dir } = seeded();
    const epics = join(dir, "epics.json");
    writeFileSync(
      epics,
      JSON.stringify({
        inProgress: ["E-1", "E-2", "E-3", "E-4"],
        closed28: [],
        readAt: "2026-11-17T06:00:00.000Z",
        complete: true,
      }),
    );
    const result = captured(() =>
      reviewOnDemand(db, "acme/widgets", {
        fresh: false,
        json: false,
        epicsFile: epics,
        policy: DEFAULT_REVIEW_POLICY,
      }),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("input epics: complete");
    expect(result.out).toContain("epics-in-flight acme/widgets");
  });

  test("refuses an epics file of another shape", () => {
    const { db, dir } = seeded();
    const epics = join(dir, "epics.json");
    writeFileSync(epics, JSON.stringify({ inProgress: "E-1" }));
    const result = captured(() =>
      reviewOnDemand(db, "acme/widgets", {
        fresh: false,
        json: false,
        epicsFile: epics,
        policy: DEFAULT_REVIEW_POLICY,
      }),
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("must hold inProgress and closed28");
  });

  test("a submission names no draft it does not keep", () => {
    const { db, dir } = seeded();
    const first = captured(() =>
      reviewOnDemand(db, "acme/widgets", {
        fresh: false,
        json: true,
        policy: DEFAULT_REVIEW_POLICY,
      }),
    );
    const hash = JSON.parse(first.out).report.inputHash as string;
    const file = join(dir, "submission.json");
    writeFileSync(
      file,
      JSON.stringify({
        findings: [
          {
            kind: "repeated-hold",
            scope: "acme/widgets",
            targets: ["#101"],
            evidence: ["item:#101"],
            inputRevision: hash,
            noMovementMs: DEFAULT_REVIEW_POLICY.noMovementMs,
            facts: {
              holdClass: "lock",
              occurrences: 3,
              interval: {},
              remedy: "split the lock",
              issue: null,
              draft: "draft-1",
            },
          },
        ],
      }),
    );
    const refused = captured(() =>
      reviewCommand(db, "acme/widgets", new Map([["submit", file]])),
    );
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(
      "file draft draft-1 is neither submitted nor kept",
    );
  });
});
