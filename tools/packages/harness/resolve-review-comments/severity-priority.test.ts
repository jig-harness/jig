/**
 * The priority a deferred finding files at, from its severity: one mapping
 * for every deferral path, and `unknown` filed as medium.
 */
import { describe, expect, it } from "bun:test";
import {
  CANONICAL_SEVERITIES,
  SEVERITY_UNKNOWN,
} from "../../../../packages/harness/src/shared/review-threads/ladder.ts";
import {
  SEVERITY_TO_PRIORITY,
  severityPriority,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/severity-priority.ts";

const SEVERITIES = [...CANONICAL_SEVERITIES, SEVERITY_UNKNOWN];

describe("SEVERITY_TO_PRIORITY", () => {
  it("files each severity at its priority, unknown as medium", () => {
    expect(SEVERITY_TO_PRIORITY).toEqual({
      unknown: 3,
      low: 4,
      medium: 3,
      high: 2,
      blocker: 1,
    });
  });

  it("covers exactly the severity vocabulary and unknown", () => {
    expect(Object.keys(SEVERITY_TO_PRIORITY).sort()).toEqual(
      [...SEVERITIES].sort(),
    );
  });

  it("refuses a token outside the vocabulary rather than filing no priority", () => {
    expect(() => severityPriority("critical")).toThrow(
      "Unknown severity 'critical'",
    );
    expect(() => severityPriority("constructor")).toThrow(
      "Unknown severity 'constructor'",
    );
  });
});
