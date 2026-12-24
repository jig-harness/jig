/**
 * The subject `file-deferred.ts` files a deferred entry under: the finding's
 * prose, never the reviewer's markers or severity line.
 */
import { describe, expect, test } from "bun:test";
import {
  entryHeading,
  entrySubject,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/entry-heading.ts";
import {
  authoritativeLines,
  hasEntry,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/deferred-identity.ts";
import {
  type DeferredEntry,
  deferredEntries,
  withDeferredEntry,
} from "../../../../packages/harness/src/shared/review-threads/deferred-section.ts";

const SOURCE = "https://github.com/o/r/pull/42#discussion_r1";

/** The entry the section holds for `finding` deferred for `reason`. */
function entry(finding: string, reason = "out of scope here"): DeferredEntry {
  const { body } = withDeferredEntry("PR body", {
    source: SOURCE,
    type: "bug",
    severity: "medium",
    category: "correctness",
    finding,
    reason,
  });
  const [only] = deferredEntries(body);
  if (only === undefined) throw new Error("no entry written");
  return only;
}

describe("the subject of a deferred finding", () => {
  test("skips the reviewer's markers and severity line for the finding's prose", () => {
    const e = entry(
      [
        "<!-- ai-review-inline -->",
        "<!-- ai-review-fp: abc123 -->",
        "🟡 **medium** · 🎯 correctness · confidence: high",
        "",
        "The retry loop never re-reads the `token`, so a refreshed one is ignored.",
      ].join("\n"),
    );
    expect(e.text).toContain("> &lt;!-- ai-review-inline -->");
    expect(entrySubject(e)).toBe(
      "The retry loop never re-reads the token, so a refreshed one is ignored.",
    );
  });

  test("takes the prose after a marker on the same line", () => {
    expect(
      entrySubject(
        entry("<!-- ai-review-inline --> Cache key ignores the locale"),
      ),
    ).toBe("Cache key ignores the locale");
  });

  test("falls back to the recorded reason when no quoted line is prose", () => {
    const e = entry(
      "<!-- ai-review-inline -->\n🟠 **high** · confidence: high",
      "needs a schema change; <!-- not a marker --> tracked separately",
    );
    expect(entrySubject(e)).toBe("needs a schema change; tracked separately");
  });

  test("keeps a plain finding's first line", () => {
    expect(entrySubject(entry("Null check missing\n\nmore detail"))).toBe(
      "Null check missing",
    );
  });

  test("skips a comment that runs over several lines", () => {
    expect(
      entrySubject(
        entry("<!-- reviewer\nmetadata -->\nThe lock is never released"),
      ),
    ).toBe("The lock is never released");
  });

  test("keeps prose that opens with a bold severity word", () => {
    expect(
      entrySubject(entry("**High** memory usage crashes the worker")),
    ).toBe("High memory usage crashes the worker");
  });

  test("skips a severity line with nothing after the word", () => {
    expect(entrySubject(entry("🟠 **high**\n\nThe cache is unbounded"))).toBe(
      "The cache is unbounded",
    );
  });
});

describe("the heading of a deferred finding", () => {
  /** Another finding's source: a review comment, and its summary key. */
  const COMMENT = "https://github.com/o/r/pull/42#issuecomment-9";
  const SUMMARY = "ai-review-backlog:issuecomment-9:abc123";

  test("names a finding whose prose is another finding's source without keying it", () => {
    for (const source of [COMMENT, SUMMARY]) {
      const heading = entryHeading(entry(source));
      expect(heading).toContain(source);
      expect(hasEntry(heading, source)).toBe(false);
    }
  });

  test("names a finding whose prose links another finding's source without keying it", () => {
    const heading = entryHeading(entry(`[the other finding](<${COMMENT}>)`));
    expect(heading).toContain(COMMENT);
    expect(hasEntry(heading, COMMENT)).toBe(false);
  });
});

test("a heading never opens a comment that hides the entry's identity", () => {
  for (const finding of [
    "<!*-- hidden",
    "<!`--` hidden",
    "<!<!-- a -->-- hidden",
  ]) {
    const e = entry(finding);
    expect(entryHeading(e)).toBe("### Finding: &lt;!-- hidden");
    const identity = `Deferred finding: ${SOURCE}`;
    expect(
      authoritativeLines([entryHeading(e), "", identity].join("\n")),
    ).toContain(identity);
  }
});

test("shortening a heading never cuts an escaped comment opener in two", () => {
  const cut = (lead: number) =>
    entrySubject(entry(`${"a".repeat(lead)}<!-- a longer text`));
  expect(cut(78)).toBe(`${"a".repeat(78)}<…`);
  expect(cut(76)).toBe(`${"a".repeat(76)}<!-…`);
  expect(cut(75)).toBe(`${"a".repeat(75)}&lt;!--…`);
});
