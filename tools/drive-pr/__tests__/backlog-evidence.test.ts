import { expect, test } from "bun:test";
import {
  classify,
  fingerprintOf,
} from "../../../packages/harness/src/skills/drive-pr/summary-findings.ts";

test("a dual-emitted backlog key can enter verification only after fresh body evidence goes away", () => {
  const path = "src/file.ts";
  const line = 12;
  const text = "The file still accepts an empty name.";
  const fingerprint = fingerprintOf(path, line, text);
  const backlog = Buffer.from(
    JSON.stringify([
      { fingerprint, path, line, comment: text, blocking: true },
    ]),
  ).toString("base64");
  const reviewedSha = "a".repeat(40);
  const input = {
    pr: 1,
    stickyCommentId: 1,
    stickyAuthor: "reviewer",
    stickyBody: `- \`${path}:${line}\` — ${text}\n<!-- ai-review-backlog: ${backlog} -->`,
    anchoredKeys: [],
    addressedFingerprints: new Set<string>(),
    reviewedSha,
  };
  expect(
    classify({ ...input, currentHead: reviewedSha }).unaddressed,
  ).toMatchObject([{ fingerprint, backlogEvidence: "re-detected" }]);
  const stale = classify({ ...input, currentHead: "b".repeat(40) });
  expect(stale.unaddressed.map((finding) => finding.fingerprint)).toEqual([
    fingerprint,
  ]);
  expect(stale.unaddressed[0]?.backlogEvidence).toBeUndefined();
});
