// Scope: what a round hands over, and which threads it may resolve.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf, type Proposal, readRound } from "./proposal.ts";

let directory: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-proposal-"));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const claim = {
  workId: "pull:github.com:1:7",
  attempt: 1,
  leaseId: "9".repeat(32),
  evidenceRevision: 1,
  authorityGeneration: 1,
  repo: "sample/widgets",
  baseSha: "a".repeat(40),
};

function measured(kind: string, text: string) {
  writeFileSync(join(directory, kind), text);
  return {
    artifactId: kind,
    kind,
    relativePath: kind,
    digest: digestOf(text),
    sizeBytes: Buffer.byteLength(text),
  };
}

function round(dispositions: Readonly<Record<string, string>>): Proposal {
  const threads = Object.keys(dispositions);
  const replies = threads.map((threadId) => ({
    threadId,
    threadRevision: 1,
    body: "Said it.",
    ...(threadId === "one" ? {} : { resolve: threadId !== "four" }),
  }));
  const patch = measured("patch", "a patch");
  return {
    workId: claim.workId,
    attempt: 1,
    evidenceRevision: 1,
    patchDigest: patch.digest,
    artifacts: [patch, measured("review-reply", JSON.stringify({ replies }))],
    threadOutcomes: threads.map((threadId) => ({
      threadId,
      threadRevision: 1,
      disposition: dispositions[threadId],
    })),
    summary: "Did it.",
  } as unknown as Proposal;
}

test.each([[["gates"]], [[]], [undefined]])(
  "a repair without a patch is a round only when it names an unrelated check: %j",
  (unrelatedChecks) => {
    const proposal = {
      workId: claim.workId,
      attempt: 1,
      evidenceRevision: 1,
      expectedHeadSha: claim.baseSha,
      localChecksPassed: false,
      ...(unrelatedChecks ? { unrelatedChecks } : {}),
      artifacts: [measured("log-summary", "The base fails too.")],
      summary: "Not the change's own.",
    } as unknown as Proposal;
    const read = () => readRound(claim, proposal, directory);
    if (unrelatedChecks?.length)
      expect(read()).toEqual({ patch: undefined, replies: [] });
    else expect(read).toThrow("The round has no patch");
  },
);

test("only a thread that the round fixed is resolved, whatever it asks for", () => {
  const { replies } = readRound(
    claim,
    round({
      one: "fixed",
      two: "replied",
      three: "needs-human",
      four: "fixed",
      five: "deferred",
      six: "rejected",
    }),
    directory,
  );
  expect(replies.map(({ threadId, resolve }) => [threadId, resolve])).toEqual([
    ["one", true],
    ["two", false],
    ["three", false],
    ["four", false],
    ["five", false],
    ["six", false],
  ]);
});
