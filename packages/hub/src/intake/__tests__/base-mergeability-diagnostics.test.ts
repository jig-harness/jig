import { describe, expect, test } from "bun:test";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import { encodeEntry, projectLogRecord } from "../../core/log-record.ts";
import { SOURCE_LOG_EVENTS, sourceDefect } from "../../program/source-log.ts";
import { repoPartition } from "../../storage/records.ts";
import {
  type MergeabilityStorage,
  mergeabilityViews,
  watchBaseMergeability,
} from "../base-mergeability.ts";
import type { IntakeDefect } from "../defect.ts";
import { readRepositoryMergeability } from "../github-base-mergeability.ts";
import type { GithubRepository } from "../github-reader-types.ts";
import { unread } from "../read.ts";
import { pullTarget } from "../targets.ts";

const FORGE = "github.com";
const REPO_ID = "10";
const PARTITION = repoPartition(FORGE, REPO_ID);
const CURRENT_TIP = "d".repeat(40);
const EARLIER_TIP = "c".repeat(40);
const HEAD_SHA = "a".repeat(40);
const CLOCK_MS = 1_765_900_000_000;
const CANARY = "provider-secret-reply-text";

const REPOSITORY: GithubRepository = {
  repositoryId: REPO_ID,
  ownerId: "9",
  owner: "sample",
  name: "widgets",
};

const VALID_PULL_8 = {
  number: 8,
  state: "OPEN",
  headRefOid: HEAD_SHA,
  baseRefName: "main",
  baseRefOid: CURRENT_TIP,
  baseRef: { target: { oid: CURRENT_TIP } },
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  potentialMergeCommit: {
    parents: { nodes: [{ oid: CURRENT_TIP }, { oid: HEAD_SHA }] },
  },
};

function makeCapture(number: number) {
  return {
    partition: PARTITION,
    target: pullTarget(number),
    number,
    watermark: 1,
    due: true,
  };
}

async function runSingleSlot(
  captures: ReturnType<typeof makeCapture>[],
  readMergeability: Parameters<
    typeof watchBaseMergeability
  >[0]["reader"]["readMergeability"],
) {
  const clock = createScriptedClock({ wallMs: CLOCK_MS });
  const controller = new AbortController();
  const defects: IntakeDefect[] = [];
  const recorded: {
    partition: string;
    batch: Parameters<MergeabilityStorage["recordMergeability"]>[1];
    askedAt: number | undefined;
    sent: boolean | undefined;
  }[] = [];

  const watching = watchBaseMergeability(
    {
      clock,
      views: mergeabilityViews(),
      storage: {
        reconcilePublishedBaseMoves: () => ({ ok: true, changed: false }),
        captureMergeability: () => captures,
        recordMergeability: (partition, batch, askedAt, sent) => {
          recorded.push({ partition, batch, askedAt, sent });
          return { ok: true, changed: false };
        },
      },
      reader: { readMergeability },
      onDefect: (defect) => {
        defects.push(defect);
      },
    },
    [{ partition: PARTITION, repositoryId: REPO_ID, bound: () => true }],
    controller.signal,
  );
  try {
    await clock.advance(0);
  } finally {
    controller.abort();
    await watching;
  }
  return { defects, recorded };
}

function pageWith(data: unknown, errors?: unknown) {
  return () => ({
    startedAtMs: CLOCK_MS,
    authorityGeneration: 1,
    async page() {
      return {
        ok: true as const,
        value: {
          authorityGeneration: 1,
          data,
          ...(errors === undefined ? {} : { errors }),
        },
      };
    },
  });
}

describe("periodic mergeability diagnostics", () => {
  test.each(["invalid-reply", "incomplete-read"] as const)(
    "logs the requested pull and closed failure code when the request returns %s with no cause",
    async (code) => {
      const { defects, recorded } = await runSingleSlot(
        [makeCapture(7)],
        async () => unread(code),
      );
      expect(defects).toEqual([
        {
          stage: "read",
          partition: PARTITION,
          target: pullTarget(7),
          cause: code,
        },
      ]);
      const [defect] = defects;
      if (!defect) throw new Error("Missing mergeability diagnostic");
      expect(
        projectLogRecord(sourceDefect(defect), CLOCK_MS, SOURCE_LOG_EVENTS),
      ).toEqual({
        droppedFields: 0,
        entry: {
          atMs: CLOCK_MS,
          level: "error",
          event: "hub.source",
          fields: {
            stage: "read",
            family: "repository",
            fault: code,
            sourceId: FORGE,
            namespace: REPO_ID,
            targetKind: "pull",
            itemId: "7",
          },
        },
      });
      // Existing retry/readiness accounting records the unanswered attempt as sent.
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        partition: PARTITION,
        askedAt: CLOCK_MS,
        sent: true,
        batch: [{ number: 7, answer: null }],
      });
    },
  );

  test("preserves a single defect when a non-malformed failure carries a cause", async () => {
    const { defects } = await runSingleSlot(
      [makeCapture(7), makeCapture(8)],
      async () => unread("server-fault", null, "TypeError"),
    );
    expect(defects).toEqual([
      {
        stage: "read",
        partition: PARTITION,
        cause: "TypeError",
      },
    ]);
  });

  test.each([
    [
      "wrong pull number",
      {
        ...VALID_PULL_8,
        number: 99,
        baseRefName: CANARY,
      },
      null,
    ],
    [
      "invalid head commit SHA",
      {
        ...VALID_PULL_8,
        number: 7,
        headRefOid: CANARY,
      },
      null,
    ],
    [
      "missing base ref",
      {
        ...VALID_PULL_8,
        number: 7,
        baseRef: { target: { oid: CANARY } },
      },
      null,
    ],
    [
      "unknown state",
      {
        ...VALID_PULL_8,
        number: 7,
        state: CANARY,
      },
      null,
    ],
    [
      "invalid closed baseRefName",
      { number: 7, state: "CLOSED", baseRefName: "" },
      { number: 7, ended: "closed" },
    ],
    [
      "invalid merged baseRefName",
      { number: 7, state: "MERGED", baseRefName: CANARY.repeat(20) },
      { number: 7, ended: "merged" },
    ],
    [
      "invalid mergeable",
      { ...VALID_PULL_8, number: 7, mergeable: CANARY },
      { number: 7, state: "clean" },
    ],
    [
      "missing mergeStateStatus",
      { ...VALID_PULL_8, number: 7, mergeStateStatus: undefined },
      { number: 7, state: "unknown" },
    ],
    ["null pull without error", null, null],
  ])(
    "reports %s without provider text and preserves valid siblings",
    async (_label, badPull, priorAnswer) => {
      const repositories = new Map([[REPO_ID, REPOSITORY]]);
      const { defects, recorded } = await runSingleSlot(
        [makeCapture(7), makeCapture(8)],
        (requests, _signal, onInvalid) =>
          readRepositoryMergeability(
            requests,
            repositories,
            pageWith({
              r0: {
                databaseId: 10,
                owner: { databaseId: 9 },
                p0: badPull,
                p1: VALID_PULL_8,
              },
            }),
            onInvalid,
          ),
      );
      expect(defects).toEqual([
        {
          stage: "read",
          partition: PARTITION,
          target: pullTarget(7),
          cause: "invalid-reply",
        },
      ]);
      const [defect] = defects;
      if (!defect) throw new Error("Missing malformed pull diagnostic");
      const projected = projectLogRecord(
        sourceDefect(defect),
        CLOCK_MS,
        SOURCE_LOG_EVENTS,
      );
      expect(projected).toEqual({
        droppedFields: 0,
        entry: {
          atMs: CLOCK_MS,
          level: "error",
          event: "hub.source",
          fields: {
            stage: "read",
            family: "repository",
            fault: "invalid-reply",
            sourceId: FORGE,
            namespace: REPO_ID,
            targetKind: "pull",
            itemId: "7",
          },
        },
      });
      if (!projected.entry) throw new Error("Missing projected log entry");
      expect(encodeEntry(projected.entry)).not.toContain(CANARY);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        partition: PARTITION,
        askedAt: CLOCK_MS,
        sent: true,
        batch: [
          { number: 7, answer: priorAnswer },
          {
            number: 8,
            answer: {
              number: 8,
              base: CURRENT_TIP,
              head: HEAD_SHA,
              ref: "main",
              state: "clean",
            },
          },
        ],
      });
    },
  );

  test("reports a mismatched repository reply without an error", async () => {
    const repositories = new Map([[REPO_ID, REPOSITORY]]);
    const { defects, recorded } = await runSingleSlot(
      [makeCapture(7)],
      (requests, _signal, onInvalid) =>
        readRepositoryMergeability(
          requests,
          repositories,
          pageWith({
            r0: {
              databaseId: 999,
              owner: { databaseId: 9 },
              p0: { ...VALID_PULL_8, number: 7 },
            },
          }),
          onInvalid,
        ),
    );
    expect(defects).toEqual([
      {
        stage: "read",
        partition: PARTITION,
        target: pullTarget(7),
        cause: "invalid-reply",
      },
    ]);
    expect(recorded[0]?.batch).toMatchObject([{ number: 7, answer: null }]);
  });

  test("does not report a legitimately unavailable comparison or a field error", async () => {
    const repositories = new Map([[REPO_ID, REPOSITORY]]);
    const { defects, recorded } = await runSingleSlot(
      [makeCapture(7), makeCapture(8), makeCapture(9)],
      (requests, _signal, onInvalid) =>
        readRepositoryMergeability(
          requests,
          repositories,
          pageWith(
            {
              r0: {
                databaseId: 10,
                owner: { databaseId: 9 },
                p0: {
                  ...VALID_PULL_8,
                  number: 7,
                  baseRefOid: EARLIER_TIP,
                  potentialMergeCommit: {
                    parents: {
                      nodes: [{ oid: EARLIER_TIP }, { oid: HEAD_SHA }],
                    },
                  },
                },
                p1: {
                  ...VALID_PULL_8,
                  number: 8,
                  mergeable: "UNKNOWN",
                },
                p2: null,
              },
            },
            [{ path: ["r0", "p2"], type: "NOT_FOUND" }],
          ),
          onInvalid,
        ),
    );
    expect(defects).toEqual([]);
    expect(recorded[0]?.batch).toMatchObject([
      { number: 7, answer: { number: 7, state: "unknown" } },
      { number: 8, answer: { number: 8, state: "unknown" } },
      { number: 9, answer: null },
    ]);
  });
});
