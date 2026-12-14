/** A review export whose rows of one review do not agree. */
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isoFromMs } from "../../shared/time.ts";
import { readReviewUsage, REVIEW_USAGE_DDL } from "../lib/review-usage-db.ts";

const DAY = 86_400_000;
const NOW = 1_795_000_000_000;
const dir = mkdtempSync(join(tmpdir(), "capacity-review-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a review-usage export read review by review", () => {
  it("leaves out whole a review whose rows disagree on its tier or time", () => {
    const path = join(dir, "export.db");
    const db = new Database(path);
    db.exec(REVIEW_USAGE_DDL);
    db.query(
      "INSERT INTO jig_review_usage_meta VALUES ('schema', 'jig-review-usage'), ('version', '1')",
    ).run();
    const add = db.query(
      "INSERT INTO jig_review_usage VALUES (?, ?, ?, ?, 1, 0, 0, 1, 0)",
    );
    const at = isoFromMs(NOW - DAY);
    add.run("whole", at, "base", "claude-opus-5-5");
    add.run("whole", at, "base", "claude-sonnet-5-5");
    add.run("tiers", at, "base", "claude-opus-5-5");
    add.run("tiers", at, "high_risk", "claude-sonnet-5-5");
    add.run("times", at, "base", "claude-opus-5-5");
    add.run("times", isoFromMs(NOW - 30 * DAY), "base", "claude-sonnet-5-5");
    add.run("untimed", "yesterday", "base", "claude-opus-5-5");
    db.close();
    const read = readReviewUsage(
      path,
      { sinceMs: NOW - 2 * DAY, untilMs: NOW },
      "review-1",
    );
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.rows.map((r) => r.reviewId)).toEqual(["whole", "whole"]);
    expect(read.value.rowsLeftOut).toBe(5);
  });
});
