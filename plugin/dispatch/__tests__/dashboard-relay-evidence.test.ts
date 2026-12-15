/**
 * Tests for Relay step 1 Work & round evidence, Merge ranking & dependency
 * holds, and backward compatibility with older version-1 snapshots and drive
 * ledgers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalogText } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import {
  type Ledger,
  parseLedger,
  renderLedger,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import type {
  ActivityInterval,
  ActivityIntervalKind,
  DependencyHoldRef,
  EvidenceGap,
  EvidenceGapKind,
  IssuePriority,
  LineSnapshot,
  MergeRankingEvidence,
  RoundEvidence,
  SharedFileRecheckHint,
  WorkChangeArea,
  WorkEvidence,
} from "../lib/dashboard-contract.ts";
import {
  buildMergeRankingEvidence,
  highestIssuePriority,
  normalizeIssuePriority,
} from "../lib/dashboard-merge-evidence.ts";
import {
  areaRulesFromCatalog,
  buildActivityIntervals,
  buildRoundEvidence,
  classifyChangedFiles,
} from "../lib/dashboard-work-evidence.ts";
import { buildLine } from "../lib/line.ts";
import { readLine, stateAnswer, writeLine } from "../lib/line-store.ts";
import { closeStateDb } from "../lib/state.ts";
import {
  input as lineInput,
  record,
  report as emptyReport,
} from "./line-fixtures.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-relay-ev-"));
  tempDirs.push(dir);
  return dir;
}

const CATALOG_YAML = `
areas:
  access-control:
    paths: ["src/auth/**"]
    reviewRisk: high
    tracker:
      flags: [security]
  api-schema:
    paths: ["src/auth/roles.ts", "src/schema/**"]
    reviewRisk: high
  storage:
    paths: ["src/store/**"]
    serialize: true
  tests:
    paths: ["**/*.test.ts"]
`;

describe("Relay step 1: Work rounds, missing-evidence gaps, areas, and intervals", () => {
  test("serializes missing rounds, unread comments, and unsampled threads as null with explicit gaps (never 0)", () => {
    const result = buildRoundEvidence({
      currentRound: 4,
      currentHead: "deadbee",
      observedAt: "2026-12-10T12:00:00.000Z",
      ledgerRounds: [
        {
          round: 1,
          head: "aaa1111",
          newComments: 5,
          unresolvedThreads: 3,
          observedAt: "2026-12-10T10:00:00.000Z",
          buildFailed: false,
          hasConflict: false,
        },
        // Round 2 completely absent -> round-missing gap.
        // Round 3 has unread comments (null) and overlapping build failure + conflict!
        {
          round: 3,
          head: "ccc3333",
          newComments: null,
          unresolvedThreads: null,
          observedAt: "2026-12-10T11:00:00.000Z",
          buildFailed: true,
          hasConflict: true,
        },
      ],
      samples: [
        // Round 3 thread sample present (first-observed wins over later sample).
        { round: 3, threads: 2, at: "2026-12-10T11:05:00.000Z" },
        { round: 3, threads: 1, at: "2026-12-10T11:10:00.000Z" },
      ],
      currentBuildFailed: true,
      currentHasConflict: true,
    });

    expect(result.rounds).toHaveLength(4);
    const [r1, r2, r3, r4] = result.rounds as [
      RoundEvidence,
      RoundEvidence,
      RoundEvidence,
      RoundEvidence,
    ];

    expect(r1.newComments).toBe(5);
    expect(r1.unresolvedThreads).toBe(3);
    expect(r1.gaps).toBeUndefined();

    // Missing round 2 -> null counts and explicit round-missing gap (never 0).
    expect(r2.newComments).toBeNull();
    expect(r2.unresolvedThreads).toBeNull();
    expect(r2.buildFailed).toBeNull();
    expect(r2.hasConflict).toBeNull();
    expect(r2.gaps?.map((g: EvidenceGap) => g.kind)).toEqual(["round-missing"]);

    // Round 3 -> unread comments stay null with comments-unread gap;
    // first-observed unresolvedThreads = 2; BOTH buildFailed and hasConflict stay true!
    expect(r3.newComments).toBeNull();
    expect(r3.unresolvedThreads).toBe(2);
    expect(r3.buildFailed).toBe(true);
    expect(r3.hasConflict).toBe(true);
    expect(r3.gaps?.map((g: EvidenceGap) => g.kind)).toEqual([
      "comments-unread",
    ]);

    // Round 4 -> current head carries overlapping build failure + conflict without collapsing either,
    // while unread comments and unsampled threads are explicit gaps (never 0).
    expect(r4.head).toBe("deadbee");
    expect(r4.newComments).toBeNull();
    expect(r4.unresolvedThreads).toBeNull();
    expect(r4.buildFailed).toBe(true);
    expect(r4.hasConflict).toBe(true);
    const r4GapKinds: EvidenceGapKind[] = (r4.gaps ?? []).map((g) => g.kind);
    expect(r4GapKinds).toEqual(["comments-unread", "threads-unread"]);
  });

  test("records missing start timestamp as explicit intervals-unread gap rather than a stall", () => {
    const missing = buildActivityIntervals({
      createdAt: null,
      nowIso: "2026-12-10T12:00:00.000Z",
    });
    expect(missing.intervals).toEqual([]);
    expect(missing.gaps.map((g) => g.kind)).toEqual(["intervals-unread"]);

    const structured = buildActivityIntervals({
      createdAt: "2026-12-10T10:00:00.000Z",
      heartbeat: "2026-12-10T11:00:00.000Z",
      nowIso: "2026-12-10T12:00:00.000Z",
      agentSince: "2026-12-10T11:00:00.000Z",
      waiting: "waiting on review past threshold",
      episodes: [
        {
          observedAt: "2026-12-10T10:15:00.000Z",
          resetAt: "2026-12-10T10:30:00.000Z",
          evidence: "rate limit",
        },
      ],
      ciActions: [
        {
          at: "2026-12-10T10:45:00.000Z",
          action: "rerun",
          detail: "lint",
        },
      ],
    });
    const kinds: ActivityIntervalKind[] = structured.intervals.map(
      (i: ActivityInterval) => i.kind,
    );
    expect(kinds).toEqual(["active", "waiting", "ci", "stalled"]);
  });

  test("drive ledger round-trips optional roundEvidence while older ledgers without it remain readable", () => {
    const baseLedger: Ledger = {
      ledgerVersion: 4,
      generation: 1,
      pr: 42,
      round: 2,
      attempts: 1,
      attemptsHead: "abc1234",
      deadlineRetries: 0,
      phase: "driving",
      lastCountedHead: "abc1234",
      verifiedSha: "",
      readyMarkedRound: 0,
      parked: [],
      held: [],
      quotaPark: null,
      takeovers: [],
      claims: [],
      decisions: [],
      driver: {
        actor: "wt-0123456789abcdef",
        clone: "/srv/repo",
        heartbeat: "2026-12-10T12:00:00.000Z",
        state: "running",
      },
      narrative: [],
      cut: [],
    };

    const legacyRendered = renderLedger(baseLedger);
    expect("body" in legacyRendered).toBe(true);
    if (!("body" in legacyRendered)) return;
    const parsedLegacy = parseLedger(legacyRendered.body);
    expect(parsedLegacy?.kind).toBe("ledger");
    if (parsedLegacy?.kind === "ledger") {
      expect(parsedLegacy.ledger.roundEvidence).toBeUndefined();
    }

    const withEvidence: Ledger = {
      ...baseLedger,
      roundEvidence: [
        {
          round: 1,
          head: "111aaaa",
          newComments: 4,
          unresolvedThreads: 2,
          observedAt: "2026-12-10T11:00:00.000Z",
          buildFailed: true,
          hasConflict: true,
        },
        {
          round: 2,
          head: "abc1234",
          newComments: null,
          unresolvedThreads: 0,
          observedAt: "2026-12-10T12:00:00.000Z",
          buildFailed: false,
          hasConflict: false,
        },
      ],
    };
    const rendered = renderLedger(withEvidence);
    expect("body" in rendered).toBe(true);
    if (!("body" in rendered)) return;
    const parsed = parseLedger(rendered.body);
    expect(parsed?.kind).toBe("ledger");
    if (parsed?.kind === "ledger") {
      expect(parsed.ledger.roundEvidence).toEqual(withEvidence.roundEvidence);
    }
  });
});

describe("Relay step 1: Merge ranking, high-risk line deduplication, and dependency holds", () => {
  test("counts each changed file at most once across overlapping high-risk areas", () => {
    const catalog = loadCatalogText(CATALOG_YAML, "test-catalog.yaml");
    const rules = areaRulesFromCatalog(catalog);

    const classified = classifyChangedFiles(
      [
        // Matches BOTH `access-control` (high risk) AND `api-schema` (high risk):
        // 286 changed lines must be counted ONCE, never 572!
        { path: "src/auth/roles.ts", additions: 200, deletions: 86 },
        // Matches `access-control` (high risk): 126 changed lines.
        { path: "src/auth/policy.ts", additions: 100, deletions: 26 },
        // Matches `storage` (not high risk, serialized): 78 changed lines.
        { path: "src/store/db.ts", additions: 60, deletions: 18 },
        // Matches `tests` (not high risk): 156 changed lines.
        { path: "tests/roles.test.ts", additions: 120, deletions: 36 },
      ],
      rules,
    );

    const areas: WorkChangeArea[] = classified.changeAreas ?? [];
    expect(areas.map((a) => a.area)).toEqual([
      "access-control",
      "api-schema",
      "storage",
      "tests",
    ]);
    expect(areas.filter((a) => a.highRisk).map((a) => a.area)).toEqual([
      "access-control",
      "api-schema",
    ]);
    expect(classified.highRiskChangedLines).toBe(286 + 126);
    expect(classified.totalChangedLines).toBe(286 + 126 + 78 + 156);
    expect(classified.gaps).toEqual([]);
  });

  test("keeps confirmed dependency holds separate from serialized unblocks and never fabricates conflicts", () => {
    const catalog = loadCatalogText(CATALOG_YAML, "test-catalog.yaml");
    const rules = areaRulesFromCatalog(catalog);

    expect(normalizeIssuePriority("P0")).toBe("urgent");
    expect(normalizeIssuePriority(2)).toBe("high");
    expect(highestIssuePriority(["low", "urgent", "medium"])).toBe("urgent");

    const holds: DependencyHoldRef[] = [
      {
        repo: "acme/core",
        item: "ITEM-97",
        title: "Enable project roles",
        url: "https://tracker.example/ITEM-97",
        source: "tracker-blocks",
      },
      {
        repo: "acme/core",
        item: "ITEM-98",
        title: "Audit guest access",
        url: "https://tracker.example/ITEM-98",
        source: "epic-plan",
      },
    ];

    const evidence: MergeRankingEvidence = buildMergeRankingEvidence({
      repo: "acme/core",
      pr: 201,
      head: "b3af109",
      readySince: "2026-12-10T11:48:00.000Z",
      observedAt: "2026-12-10T12:00:00.000Z",
      baseBranch: "main",
      baseHead: "0001111",
      issuePriorities: ["high", "urgent"],
      dependencyHoldsReleased: holds,
      files: [
        { path: "src/auth/roles.ts", additions: 200, deletions: 86 },
        { path: "src/auth/policy.ts", additions: 100, deletions: 26 },
      ],
      areaRules: rules,
      otherReady: [
        {
          repo: "acme/core",
          pr: 203,
          head: "fd12c0f",
          baseBranch: "main",
          files: ["src/auth/policy.ts", "src/copy/hints.ts"],
          // No fresh conflict confirmation -> must stay false.
        },
        {
          repo: "acme/core",
          pr: 204,
          head: "77c91e0",
          baseBranch: "release-2",
          files: ["src/auth/policy.ts"],
        },
      ],
    });

    const prio: IssuePriority = evidence.issuePriority;
    expect(prio).toBe("urgent");
    expect(evidence.dependencyHoldsReleased).toEqual(holds);
    expect(evidence.highRiskChangedLines).toBe(412);
    expect(evidence.totalChangedLines).toBe(412);
    expect(evidence.baseBranch).toBe("main");
    expect(evidence.baseHead).toBe("0001111");
    const hints: SharedFileRecheckHint[] = evidence.recheckHints;
    expect(hints).toEqual([
      {
        pr: 203,
        head: "fd12c0f",
        sharedFiles: ["src/auth/policy.ts"],
        conflictConfirmed: false,
      },
    ]);
  });

  test("older version-1 LineSnapshot without Relay fields stays readable without migration, and buildLine populates Relay fields", () => {
    const dir = scratch();
    const legacySnapshot: LineSnapshot = {
      version: 1,
      runId: "legacy-1",
      startedAt: "2026-12-10T12:00:00.000Z",
      finishedAt: "2026-12-10T12:00:04.000Z",
      exitStatus: 0,
      apply: true,
      applyWithheld: null,
      intervalMs: 120_000,
      longestTickMs: 4000,
      plugin: "0.390.0",
      timeZone: "UTC",
      accounts: [],
      lastAccount: null,
      sessions: [],
      needs: [],
      queue: [],
      repos: [
        {
          slug: "acme/core",
          path: "/srv/core",
          stages: ["drive"],
          refused: null,
          failedReads: [],
          notes: [],
        },
      ],
    };
    writeLine(legacySnapshot, "{}", dir);
    const read = readLine(dir);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value?.runId).toBe("legacy-1");
    expect(read.value?.summary).toBeUndefined();
    expect(read.value?.health).toBeUndefined();

    // Now build a live LineSnapshot with Relay metadata and verify round-trip through SQLite.
    const report = emptyReport({
      slug: "acme/core",
      path: "/srv/core",
      board: {
        ok: true,
        reason: null,
        cards: [
          {
            number: 201,
            url: "https://github.com/acme/core/pull/201",
            title: "Migrate permissions",
            head: "b3af109",
            place: "ready",
            route: "drive",
            held: false,
            lane: "merge-now",
            says: "ready to merge",
            waitsOn: { kind: "person", act: "merge" },
            conditions: [],
            failing: [],
            requested: [],
            command: null,
            withheld: null,
            unblocks: [205],
            since: "2026-12-10T11:48:00.000Z",
            baseBranch: "main",
            baseHead: "0001111",
            mergeable: "MERGEABLE",
          },
        ],
        unread: [],
        pending: [],
        ms: 100,
        cost: 1,
        remaining: 4999,
      },
    });
    const sessionRecord = record({
      repo: "acme/core",
      action: "rearm",
      pr: 202,
      samples: [{ round: 1, threads: 3, at: "2026-12-10T11:50:00.000Z" }],
    });
    const catalog = loadCatalogText(CATALOG_YAML, "catalog.yaml");
    const built = buildLine(
      lineInput({
        reports: [report],
        records: [sessionRecord],
        inputs: new Map([
          [
            "/srv/core",
            {
              drives: [
                {
                  number: 202,
                  url: "https://github.com/acme/core/pull/202",
                  title: "Fix schema",
                  head: "cafe123",
                  class: "driven",
                  why: "running",
                  evidence: {
                    round: 2,
                    heartbeat: "2026-12-10T11:55:00.000Z",
                  },
                },
              ],
              known: [],
              sessions: { ok: true, source: "test", workspaces: [] },
              areaRules: areaRulesFromCatalog(catalog),
              prFiles: new Map([
                [
                  201,
                  [
                    {
                      path: "src/auth/roles.ts",
                      additions: 200,
                      deletions: 86,
                    },
                  ],
                ],
              ]),
              dependencyHolds: new Map([
                [
                  201,
                  [
                    {
                      repo: "acme/core",
                      item: "ITEM-97",
                      title: "Follow-on role work",
                      url: null,
                      source: "tracker-blocks",
                    },
                  ],
                ],
              ]),
            },
          ],
        ]),
      }),
    );

    expect(built.ready?.[0]?.unblocks).toEqual([205]);
    expect(built.ready?.[0]?.mergeEvidence?.dependencyHoldsReleased).toEqual([
      {
        repo: "acme/core",
        item: "ITEM-97",
        title: "Follow-on role work",
        url: null,
        source: "tracker-blocks",
      },
    ]);
    expect(built.ready?.[0]?.mergeEvidence?.highRiskChangedLines).toBe(286);
    expect(built.ready?.[0]?.workEvidence?.head).toBe("b3af109");
    expect(built.ready?.[0]?.workEvidence?.additions).toBe(200);
    expect(built.ready?.[0]?.workEvidence?.deletions).toBe(86);
    const workEv: WorkEvidence | undefined = built.sessions[0]?.workEvidence;
    expect(workEv?.rounds).toHaveLength(2);
    expect(workEv?.rounds[0]?.unresolvedThreads).toBe(3);
    expect(workEv?.rounds[0]?.newComments).toBeNull();
    expect(built.summary).toEqual({
      sessions: 1,
      needs: 0,
      ready: 1,
      mergeNow: 1,
      queue: 0,
      repos: 1,
      hosts: 1,
      openDecisions: 0,
    });

    writeLine(built, "{}", dir);
    const answered = stateAnswer(
      Date.parse("2026-12-10T12:00:10.000Z"),
      dir,
      null,
    );
    expect(answered.ok).toBe(true);
    if (!answered.ok) return;
    expect(answered.value.line?.ready?.[0]?.mergeEvidence).toEqual(
      built.ready?.[0]?.mergeEvidence,
    );
    expect(answered.value.line?.ready?.[0]?.workEvidence).toEqual(
      built.ready?.[0]?.workEvidence,
    );
    expect(answered.value.line?.sessions[0]?.workEvidence).toEqual(workEv);
  });
});
