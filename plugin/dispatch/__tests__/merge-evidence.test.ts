import { describe, expect, it, mock } from "bun:test";
import { ok } from "../../shared/outcome.ts";
import { failedBy, outboundFailure } from "../../shared/outbound/failure.ts";
import type { ForgeFacts } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const CONFIG = "dispatch: {}\n";
const facts = {
  head: HEAD,
  delegated: { changedFiles: 1 },
} as unknown as ForgeFacts;
const comparison = {
  files: [
    {
      filename: ".config/jig.yaml",
      status: "modified",
      additions: 1,
      deletions: 1,
    },
  ],
  commits: [{ sha: HEAD, commit: { message: "chore(dispatch): configure" } }],
  total_commits: 1,
  merge_base_commit: { sha: BASE },
};

const actualForge = await import(
  "../../skills/drive-pr/scripts/lib/default-branch.ts"
);
type JsonRead = Awaited<ReturnType<typeof actualForge.ghJson>>;
let overlayAnswer: JsonRead = ok(null);
mock.module("../../skills/drive-pr/scripts/lib/default-branch.ts", () => ({
  ...actualForge,
  ghJson: async (args: string[]) =>
    args[1] === "graphql" ? overlayAnswer : ok(comparison),
}));
const { mergeComparison } = await import("../lib/merge-evidence.ts");

function blob(mode = 0o100644) {
  return {
    entry: {
      mode,
      object: { text: CONFIG, isTruncated: false },
    },
  };
}

function compare() {
  return mergeComparison("example/project", facts, BASE);
}

describe("delegated merge configuration comparison", () => {
  it("returns a complete overlay read", async () => {
    overlayAnswer = ok({
      data: { repository: { before: blob(), after: blob() } },
    });
    expect(await compare()).toMatchObject({
      ok: true,
      value: { overlay: { before: CONFIG, after: CONFIG } },
    });
  });

  it("preserves the governed outbound failure instead of dropping the overlay", async () => {
    const limited = outboundFailure(
      "rate-limited",
      "the forge rate limit holds the overlay read",
    );
    overlayAnswer = failedBy("unreadable", limited, limited.reason);
    expect(await compare()).toEqual({
      ok: false,
      reason: "the forge rate limit holds the overlay read",
    });
  });

  it("refuses a partial GraphQL answer instead of dropping the overlay", async () => {
    overlayAnswer = ok({
      data: { repository: { before: blob(), after: blob() } },
      errors: [{ message: "the after blob did not read" }],
    });
    expect(await compare()).toEqual({
      ok: false,
      reason: "the compared dispatch configuration did not read completely",
    });
  });

  it("refuses an unsuitable blob instead of dropping the overlay", async () => {
    overlayAnswer = ok({
      data: {
        repository: { before: blob(0o120000), after: blob() },
      },
    });
    expect(await compare()).toEqual({
      ok: false,
      reason:
        "the compared dispatch configuration is not an untruncated regular file with the same mode at both commits",
    });
  });
});
