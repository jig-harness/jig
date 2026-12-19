import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sha256Hex } from "../digest.ts";
import {
  parseModeRecord,
  parseOrgDefault,
  serializeModeRecord,
} from "../mode-record.ts";
import {
  branchProblem,
  registryPath,
  subjectKey,
  subjectProblem,
} from "../subjects.ts";
import { REPO, recordText, START_MS, TRACKER } from "./fixtures.ts";

describe("mode records", () => {
  test("serialize canonically, one line with a fixed key order, and parse back", () => {
    const text = recordText({
      mode: "unmanaged",
      pinnedInstanceId: null,
      authorityGeneration: 2,
      priorDigest: "a".repeat(64),
      drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS },
    });
    expect(text).toBe(
      `{"schemaVersion":1,"mode":"unmanaged","pinnedInstanceId":null,"authorityGeneration":2,"updatedAtMs":${START_MS},"priorDigest":"${"a".repeat(64)}","drainedRemoval":{"authorizedBy":"owner-1","drainedAtMs":${START_MS}}}\n`,
    );
    const parsed = parseModeRecord(text);
    expect(parsed.ok && serializeModeRecord(parsed.value)).toBe(text);
  });

  test("a drained removal on a managed record, a short digest or a wrong schema version is corrupt", () => {
    const valid = JSON.parse(recordText()) as Record<string, unknown>;
    for (const fields of [
      { drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS } },
      { priorDigest: "abc" },
      { schemaVersion: 2 },
      { updatedAtMs: 1.5 },
    ])
      expect(
        parseModeRecord(`${JSON.stringify({ ...valid, ...fields })}\n`).ok,
      ).toBe(false);
  });

  test("a namespace declaration is never-enrolled and unmanaged, nothing else", () => {
    const line = (fields: Record<string, unknown>) =>
      `${JSON.stringify({ schemaVersion: 1, mode: "unmanaged", neverEnrolled: true, updatedAtMs: START_MS, priorDigest: null, ...fields })}\n`;
    expect(parseOrgDefault(line({})).ok).toBe(true);
    for (const fields of [{ neverEnrolled: false }, { mode: "managed" }])
      expect(parseOrgDefault(line(fields)).ok).toBe(false);
  });
});

describe("subject keys", () => {
  test("a tracker namespace is keyed by the SHA-256 of its instance and namespace IDs", async () => {
    const expected = createHash("sha256")
      .update(`${TRACKER.trackerInstanceId}\n${TRACKER.trackerNamespace}`)
      .digest("hex");
    expect(await registryPath(TRACKER)).toBe(`trackers/${expected}.json`);
    expect(await sha256Hex("abc")).toBe(
      createHash("sha256").update("abc").digest("hex"),
    );
  });

  test("a repository is keyed by its stable ID", async () => {
    expect(await registryPath({ ...REPO, repoId: "42" })).toBe("repos/42.json");
  });

  test("a branch name follows Git's ref-name rules, so revision syntax never names another commit", () => {
    for (const branch of [
      "main~1",
      "main^",
      "main^{commit}",
      "main@{1}",
      "@",
      "a:b",
      "a?",
      "a*",
      "a[0]",
      "a\\b",
      ".hidden",
      "a/.b",
      "a.lock",
      "a.lock/b",
      "a.",
      "a..b",
      "-a",
      "/a",
      "a/",
      "a//b",
      "a b",
      "a\u007fb",
      "",
    ])
      expect({ branch, problem: branchProblem(branch) }).toMatchObject({
        problem: expect.any(String),
      });
    for (const branch of ["main", "feature/work-1", "release/1.2", "a@b"])
      expect(branchProblem(branch)).toBeNull();
  });

  test("the owning namespace is part of a repository's identity", () => {
    expect(subjectKey({ ...REPO, ownerId: "owner-2" })).not.toBe(
      subjectKey(REPO),
    );
  });

  test("IDs that could escape the registry directory or collide are refused", () => {
    for (const subject of [
      { ...REPO, repoId: ".." },
      { ...REPO, repoId: "a\\b" },
      { ...REPO, forgeId: "" },
      { kind: "repository", forgeId: "f", repoId: "1" },
      { ...REPO, ownerId: "o\u0085" },
      { kind: "tracker", trackerInstanceId: "a\nb", trackerNamespace: "c" },
      { kind: "tracker", trackerInstanceId: "a", trackerNamespace: "" },
      { kind: "other", repoId: "1" },
    ])
      expect(subjectProblem(subject)).not.toBeNull();
    expect(subjectProblem(TRACKER)).toBeNull();
    expect(subjectProblem(REPO)).toBeNull();
  });
});
