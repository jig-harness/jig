// Scope: the failed checks of a commit's newest completed run, from the
// observations the Hub keeps for the commit.
import { describe, expect, test } from "bun:test";
import { commitTarget } from "../../packages/hub/src/intake/targets.ts";
import { connect } from "../../packages/hub/src/storage/connection.ts";
import { failedCommitChecks } from "../../packages/hub/src/storage/source-checks.ts";
import type { HubStorage } from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import {
  FORGE,
  HEAD,
  openIntakeStorage,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";

const check = (
  name: string,
  status: "failed" | "passed" | "running",
  more: { runId?: string; at?: number } = {},
) => ({
  name,
  status,
  runId: more.runId ?? "1",
  at: more.at ?? CLOCK_MS,
});

function record(
  storage: HubStorage,
  checks: readonly ReturnType<typeof check>[],
) {
  const captured = storage.captureSourceTarget({
    partition: REPO_PARTITION,
    target: commitTarget(HEAD),
  });
  const decision = storage.recordTrustedRead({
    captured,
    sourceUpdatedAtMs: Math.max(...checks.map(({ at }) => at)),
    coverage: "complete",
    reads: checks.map(({ name, status, runId, at }) => ({
      kind: "ci",
      repositoryId: String(REPO_ID),
      observation: {
        sourceInstanceId: FORGE,
        repo: "example-owner/sample",
        provider: "github-actions",
        runId,
        runAttempt: 1,
        headSha: HEAD,
        checkName: name,
        observedAtMs: at,
        status,
      },
    })),
  });
  if (!decision.ok) throw new TypeError(decision.code);
}

describe("the failed checks of a base commit", () => {
  test("a failed check counts, and a green run afterwards clears it", () => {
    using open = openIntakeStorage();
    const connection = connect(open.config);
    try {
      record(open.storage, [check("gates", "failed")]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual(["gates"]);
      record(open.storage, [check("gates", "passed", { at: CLOCK_MS + 1 })]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([]);
    } finally {
      connection.sqlite.close();
    }
  });

  test("a running run leaves the newest completed one to decide", () => {
    using open = openIntakeStorage();
    const connection = connect(open.config);
    try {
      record(open.storage, [
        check("gates", "failed", { at: CLOCK_MS }),
        check("gates", "running", { runId: "2", at: CLOCK_MS + 1 }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual(["gates"]);
      record(open.storage, [
        check("gates", "passed", { runId: "2", at: CLOCK_MS + 2 }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([]);
    } finally {
      connection.sqlite.close();
    }
  });
});
