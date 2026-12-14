import { describe, expect, test } from "bun:test";
import type { StewardDigest } from "../../../dispatch/lib/steward.ts";
import {
  inspectStewardDigest,
  STEWARD_DIGEST_DEFAULT_MAX_BYTES,
  summarizeStewardDigest,
} from "../../../dispatch/lib/steward-digest-view.ts";

function largeDigest(): StewardDigest {
  const bigChunk = "x".repeat(60_000);
  const bigTail = "log line with diagnostic output\n".repeat(400);
  return {
    version: 1,
    repo: "owner/repo",
    backlog: [
      { kind: "cause", target: "run-1", facts: "" },
      { kind: "rearm", target: "PR #42", facts: "exit=1" },
    ],
    remit: ["settle"],
    drives: [
      {
        number: 42,
        head: "abc1234",
        url: "https://example.test/pr/42",
        title: "Transient failure PR",
        why: "transient failure",
        class: "stopped-unknown",
        reason: "transient failure",
        evidence: { exit: 1, stewardFacts: "exit=1" },
      } as unknown as StewardDigest["drives"][number],
    ],
    needs: [],
    framed: [],
    queue: Array.from({ length: 25 }, (_, i) => ({
      identifier: `#${100 + i}`,
      title: `Queued item ${i} with a reasonably descriptive title`,
      priority: 2,
      type: "chore",
      size: "s",
      assignee: null,
      createdAt: "2026-10-01T00:00:00.000Z",
      labels: ["area:dispatch"],
      description: "Detailed issue description text ".repeat(30),
    })) as unknown as StewardDigest["queue"],
    passes: [
      {
        record: "pass-1",
        action: "pickup",
        target: "#100",
        question: "Should we proceed? ".repeat(60),
        said: "Recommended: Option A. ".repeat(80),
      },
    ],
    failures: [],
    load: null,
    history: Array.from({ length: 50 }, (_, i) => ({
      id: `hist-${i}`,
      kind: "tick",
      detail: "historical sqlite row payload ".repeat(20),
    })),
    unreported: Array.from({ length: 5 }, (_, i) => ({
      record: `run-${i + 1}`,
      action: "pickup" as const,
      target: `#${200 + i}`,
      endedAt: "2026-10-12T00:00:00.000Z",
      exit: { code: 1, signal: null },
      result: null,
      transcript: `/tmp/transcript-${i + 1}.jsonl`,
      excerpt: {
        untrusted: true as const,
        cut: false,
        turns: [{ role: "assistant", text: bigChunk }],
        toolErrors: [],
      } as unknown as NonNullable<
        StewardDigest["unreported"]
      >[number]["excerpt"],
      output: { untrusted: true as const, tail: bigTail, truncated: false },
    })),
    targets: [
      {
        target: "PR #42",
        workspace: {
          ok: false,
          failure: { code: "unreadable", reason: "none" },
        },
        lastPass: {
          record: "launch-42",
          output: { untrusted: true, tail: bigTail, truncated: false },
        },
        pullRequests: { ok: true, value: [] },
        checks: { ok: true, value: [] },
      },
      ...Array.from({ length: 20 }, (_, i) => ({
        target: `#${300 + i}`,
        workspace: {
          ok: false as const,
          failure: { code: "unreadable" as const, reason: "none" },
        },
        lastPass: {
          record: `hist-launch-${i}`,
          output: { untrusted: true as const, tail: bigTail, truncated: false },
        },
        pullRequests: { ok: true as const, value: [] },
        checks: { ok: true as const, value: [] },
      })),
    ],
    releases: [],
    targetHistoryLimit: 20,
    refused: [],
  };
}

describe("steward digest bounded summary & inspect", () => {
  test("summarizeStewardDigest bounds worst-case 400+ KB digest to <= 30 KB default", () => {
    const full = largeDigest();
    const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    expect(fullBytes).toBeGreaterThan(350_000);

    const summary = summarizeStewardDigest(full);
    const summaryBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
    expect(summaryBytes).toBeLessThanOrEqual(STEWARD_DIGEST_DEFAULT_MAX_BYTES);

    // Core backlog and repo identity remain intact.
    expect(summary.version).toBe(1);
    expect(summary.repo).toBe("owner/repo");
    expect(summary.backlog).toEqual(full.backlog);
    // Unreported runs carry inspect pointers instead of full 60 KB excerpts.
    const unreported = summary.unreported as Array<Record<string, unknown>>;
    expect(unreported).toHaveLength(5);
    expect((unreported[0]?.excerpt as Record<string, unknown>)?.inspect).toBe(
      "run-1",
    );
  });

  test("inspectStewardDigest returns full untruncated excerpt and output for a chosen target or record", () => {
    const full = largeDigest();
    const inspectedRun = inspectStewardDigest(full, "run-1");
    expect(inspectedRun).not.toBeNull();
    expect(inspectedRun?.unreported).toEqual([full.unreported?.[0]]);

    const inspectedTarget = inspectStewardDigest(full, "#305");
    expect(inspectedTarget).not.toBeNull();
    expect(inspectedTarget?.targets).toHaveLength(1);
    const inspectedTargets = (inspectedTarget?.targets ?? []) as Array<{
      lastPass: { output: { tail: string } };
    }>;
    expect(
      inspectedTargets[0]?.lastPass.output.tail.length ?? 0,
    ).toBeGreaterThan(10_000);

    const inspectedHistory = inspectStewardDigest(full, "history");
    expect(inspectedHistory?.history).toHaveLength(50);

    expect(inspectStewardDigest(full, "nonexistent-id")).toBeNull();
  });
});
