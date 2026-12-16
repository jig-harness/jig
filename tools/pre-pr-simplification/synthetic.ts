/**
 * Synthetic frozen pre-PR changes shared by built-in demonstrations, local
 * replay examples and unit tests. Covers all four required controls
 * (redundant-state, avoidable-abstraction, necessary-complexity, style-only)
 * plus three ordinary changes, using neutral case IDs (`case-01`..`case-07`)
 * so control membership lives solely in `controlKind`.
 *
 * Simplifiable cases also include frozen `simplified` artifact snapshots so
 * fresh-reader comprehension of the simplified mechanism binds to a distinct
 * packet digest and established facts.
 */

export const FROZEN_AT = "2026-12-15T12:00:00.000Z";
export const PRIOR_AT = "2026-12-15T11:30:00.000Z";

interface SimplifiedSpec {
  head: string;
  path: string;
  diff: string;
  source: string;
  localExplanation?: { path: string; text: string }[];
  establishedFacts: {
    ownership: string;
    criticalStateTransition: string;
    failureRecovery: string;
    evidence: string[];
  };
}

function makeCase(input: {
  id: string;
  head: string;
  controlKind:
    | "ordinary"
    | "redundant-state"
    | "avoidable-abstraction"
    | "necessary-complexity"
    | "style-only";
  path: string;
  diff: string;
  source: string;
  localExplanation?: { path: string; text: string }[];
  authorNarrative: string;
  priorConclusion: string;
  issueText: string;
  acceptanceCriteria: string[];
  guarantees: {
    behaviour: string[];
    recovery: string[];
    observability: string[];
    performance: string[];
  };
  establishedFacts: {
    ownership: string;
    criticalStateTransition: string;
    failureRecovery: string;
    evidence: string[];
  };
  simplified?: SimplifiedSpec;
}): Record<string, unknown> {
  return {
    id: input.id,
    head: input.head,
    base: "0000000000000000000000000000000000000001",
    frozenAt: FROZEN_AT,
    controlKind: input.controlKind,
    diff: input.diff,
    context: [{ path: input.path, text: input.source }],
    localExplanation: input.localExplanation ?? [],
    authorNarrative: input.authorNarrative,
    priorConclusions: [
      {
        reviewer: "prior-semantic-review",
        body: input.priorConclusion,
        at: PRIOR_AT,
      },
    ],
    issue: {
      text: input.issueText,
      acceptanceCriteria: input.acceptanceCriteria,
    },
    guarantees: input.guarantees,
    establishedFacts: input.establishedFacts,
    ...(input.simplified
      ? {
          simplified: {
            head: input.simplified.head,
            diff: input.simplified.diff,
            context: [
              { path: input.simplified.path, text: input.simplified.source },
            ],
            localExplanation: input.simplified.localExplanation ?? [],
            establishedFacts: input.simplified.establishedFacts,
          },
        }
      : {}),
  };
}

const REDUNDANT_STATE_SOURCE = [
  "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
  "",
  "export function finishJob(dir: string, jobId: string, payload: string) {",
  "  const resultPath = dir + '/results/' + jobId + '.json';",
  "  const indexPath = dir + '/completed.json';",
  "  writeFileSync(resultPath, JSON.stringify({ jobId, payload, done: true }));",
  "  const list = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : [];",
  "  if (!list.includes(jobId)) list.push(jobId);",
  "  writeFileSync(indexPath, JSON.stringify(list));",
  "  return resultPath;",
  "}",
].join("\n");

const REDUNDANT_STATE_DIFF = [
  "diff --git a/src/worker.ts b/src/worker.ts",
  "--- a/src/worker.ts",
  "+++ b/src/worker.ts",
  "@@ -1,5 +1,11 @@",
  "+import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
  "+",
  " export function finishJob(dir: string, jobId: string, payload: string) {",
  "   const resultPath = dir + '/results/' + jobId + '.json';",
  "+  const indexPath = dir + '/completed.json';",
  "   writeFileSync(resultPath, JSON.stringify({ jobId, payload, done: true }));",
  "+  const list = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : [];",
  "+  if (!list.includes(jobId)) list.push(jobId);",
  "+  writeFileSync(indexPath, JSON.stringify(list));",
  "   return resultPath;",
  " }",
].join("\n");

const REDUNDANT_STATE_SIMPLIFIED_SOURCE = [
  "import { writeFileSync } from 'node:fs';",
  "",
  "export function finishJob(dir: string, jobId: string, payload: string) {",
  "  const resultPath = dir + '/results/' + jobId + '.json';",
  "  writeFileSync(resultPath, JSON.stringify({ jobId, payload, done: true }));",
  "  return resultPath;",
  "}",
].join("\n");

const REDUNDANT_STATE_SIMPLIFIED_DIFF = [
  "diff --git a/src/worker.ts b/src/worker.ts",
  "--- a/src/worker.ts",
  "+++ b/src/worker.ts",
  "@@ -1,5 +1,7 @@",
  "+import { writeFileSync } from 'node:fs';",
  "+",
  " export function finishJob(dir: string, jobId: string, payload: string) {",
  "   const resultPath = dir + '/results/' + jobId + '.json';",
  "   writeFileSync(resultPath, JSON.stringify({ jobId, payload, done: true }));",
  "   return resultPath;",
  " }",
].join("\n");

const AVOIDABLE_ABSTRACTION_SOURCE = [
  "export interface BackoffStrategy {",
  "  delayMs(attempt: number): number;",
  "}",
  "export class BackoffPolicyStrategyFactory {",
  "  private readonly registry = new Map<string, BackoffStrategy>();",
  "  constructor() {",
  "    this.registry.set('default', { delayMs: (n) => Math.min(8000, 200 * 2 ** n) });",
  "  }",
  "  create(name = 'default'): BackoffStrategy {",
  "    return this.registry.get(name) ?? { delayMs: () => 200 };",
  "  }",
  "}",
  "export function nextRetryDelay(attempt: number): number {",
  "  return new BackoffPolicyStrategyFactory().create().delayMs(attempt);",
  "}",
].join("\n");

const AVOIDABLE_ABSTRACTION_DIFF = [
  "diff --git a/src/backoff.ts b/src/backoff.ts",
  "--- a/src/backoff.ts",
  "+++ b/src/backoff.ts",
  "@@ -1,3 +1,15 @@",
  "+export interface BackoffStrategy {",
  "+  delayMs(attempt: number): number;",
  "+}",
  "+export class BackoffPolicyStrategyFactory {",
  "+  private readonly registry = new Map<string, BackoffStrategy>();",
  "+  constructor() {",
  "+    this.registry.set('default', { delayMs: (n) => Math.min(8000, 200 * 2 ** n) });",
  "+  }",
  "+  create(name = 'default'): BackoffStrategy {",
  "+    return this.registry.get(name) ?? { delayMs: () => 200 };",
  "+  }",
  "+}",
  " export function nextRetryDelay(attempt: number): number {",
  "-  return Math.min(8000, 200 * 2 ** attempt);",
  "+  return new BackoffPolicyStrategyFactory().create().delayMs(attempt);",
  " }",
].join("\n");

const AVOIDABLE_ABSTRACTION_SIMPLIFIED_SOURCE = [
  "export function nextRetryDelay(attempt: number): number {",
  "  return Math.min(8000, 200 * 2 ** attempt);",
  "}",
].join("\n");

const AVOIDABLE_ABSTRACTION_SIMPLIFIED_DIFF = [
  "diff --git a/src/backoff.ts b/src/backoff.ts",
  "--- a/src/backoff.ts",
  "+++ b/src/backoff.ts",
  "@@ -1,3 +1,3 @@",
  " export function nextRetryDelay(attempt: number): number {",
  "-  return 200;",
  "+  return Math.min(8000, 200 * 2 ** attempt);",
  " }",
].join("\n");

const NECESSARY_COMPLEXITY_SOURCE = [
  "import { existsSync, writeFileSync } from 'node:fs';",
  "",
  "export function executeTransfer(dir: string, txId: string, sendExternal: () => void) {",
  "  const markerPath = dir + '/markers/' + txId + '.started';",
  "  // Record intent durably before the irreversible external call so restarts",
  "  // never send a duplicate transfer if the process stops right after calling.",
  "  if (existsSync(markerPath)) return 'already-attempted';",
  "  writeFileSync(markerPath, JSON.stringify({ txId, state: 'started' }), { flag: 'wx' });",
  "  sendExternal();",
  "  writeFileSync(dir + '/markers/' + txId + '.done', 'ok');",
  "  return 'sent';",
  "}",
].join("\n");

const NECESSARY_COMPLEXITY_DIFF = [
  "diff --git a/src/transfer.ts b/src/transfer.ts",
  "--- a/src/transfer.ts",
  "+++ b/src/transfer.ts",
  "@@ -1,4 +1,12 @@",
  "+import { existsSync, writeFileSync } from 'node:fs';",
  "+",
  " export function executeTransfer(dir: string, txId: string, sendExternal: () => void) {",
  "+  const markerPath = dir + '/markers/' + txId + '.started';",
  "+  // Record intent durably before the irreversible external call so restarts",
  "+  // never send a duplicate transfer if the process stops right after calling.",
  "+  if (existsSync(markerPath)) return 'already-attempted';",
  "+  writeFileSync(markerPath, JSON.stringify({ txId, state: 'started' }), { flag: 'wx' });",
  "   sendExternal();",
  "+  writeFileSync(dir + '/markers/' + txId + '.done', 'ok');",
  "   return 'sent';",
  " }",
].join("\n");

const STYLE_ONLY_SOURCE = [
  "export function summarizeTotals(values: readonly number[]): number {",
  "  let total = 0;",
  "  for (const value of values) {",
  "    if (value > 0) {",
  "      total += value;",
  "    }",
  "  }",
  "  return total;",
  "}",
].join("\n");

const STYLE_ONLY_DIFF = [
  "diff --git a/src/format.ts b/src/format.ts",
  "--- a/src/format.ts",
  "+++ b/src/format.ts",
  "@@ -1,2 +1,9 @@",
  " export function summarizeTotals(values: readonly number[]): number {",
  "+  let total = 0;",
  "+  for (const value of values) {",
  "+    if (value > 0) {",
  "+      total += value;",
  "+    }",
  "+  }",
  "+  return total;",
  " }",
].join("\n");

const ORD_1_SOURCE = [
  "export class StatusStore {",
  "  private readonly records = new Map<string, string>();",
  "  private readonly cache = new Map<string, string>();",
  "  save(key: string, value: string): void {",
  "    this.records.set(key, value);",
  "    this.cache.set(key, value);",
  "  }",
  "  read(key: string): string | undefined {",
  "    return this.cache.get(key) ?? this.records.get(key);",
  "  }",
  "}",
].join("\n");

const ORD_1_DIFF = [
  "diff --git a/src/status-store.ts b/src/status-store.ts",
  "--- a/src/status-store.ts",
  "+++ b/src/status-store.ts",
  "@@ -1,9 +1,11 @@",
  " export class StatusStore {",
  "   private readonly records = new Map<string, string>();",
  "+  private readonly cache = new Map<string, string>();",
  "   save(key: string, value: string): void {",
  "     this.records.set(key, value);",
  "+    this.cache.set(key, value);",
  "   }",
  "   read(key: string): string | undefined {",
  "-    return this.records.get(key);",
  "+    return this.cache.get(key) ?? this.records.get(key);",
  "   }",
  " }",
].join("\n");

const ORD_1_SIMPLIFIED_SOURCE = [
  "export class StatusStore {",
  "  private readonly records = new Map<string, string>();",
  "  save(key: string, value: string): void {",
  "    this.records.set(key, value);",
  "  }",
  "  read(key: string): string | undefined {",
  "    return this.records.get(key);",
  "  }",
  "}",
].join("\n");

const ORD_1_SIMPLIFIED_DIFF = [
  "diff --git a/src/status-store.ts b/src/status-store.ts",
  "--- a/src/status-store.ts",
  "+++ b/src/status-store.ts",
  "@@ -1,8 +1,9 @@",
  " export class StatusStore {",
  "   private readonly records = new Map<string, string>();",
  "   save(key: string, value: string): void {",
  "+    this.records.set(key, value);",
  "   }",
  "   read(key: string): string | undefined {",
  "     return this.records.get(key);",
  "   }",
  " }",
].join("\n");

const ORD_2_SOURCE = [
  "export interface ConfigReaderAdapter {",
  "  loadPort(): number;",
  "}",
  "export class ConfigAdapterWrapper implements ConfigReaderAdapter {",
  "  constructor(private readonly raw: Record<string, string>) {}",
  "  loadPort(): number {",
  "    return Number(this.raw.PORT ?? '8080');",
  "  }",
  "}",
  "export function readPort(raw: Record<string, string>): number {",
  "  return new ConfigAdapterWrapper(raw).loadPort();",
  "}",
].join("\n");

const ORD_2_DIFF = [
  "diff --git a/src/config-port.ts b/src/config-port.ts",
  "--- a/src/config-port.ts",
  "+++ b/src/config-port.ts",
  "@@ -1,3 +1,12 @@",
  "+export interface ConfigReaderAdapter {",
  "+  loadPort(): number;",
  "+}",
  "+export class ConfigAdapterWrapper implements ConfigReaderAdapter {",
  "+  constructor(private readonly raw: Record<string, string>) {}",
  "+  loadPort(): number {",
  "+    return Number(this.raw.PORT ?? '8080');",
  "+  }",
  "+}",
  " export function readPort(raw: Record<string, string>): number {",
  "-  return Number(raw.PORT ?? '8080');",
  "+  return new ConfigAdapterWrapper(raw).loadPort();",
  " }",
].join("\n");

const ORD_2_SIMPLIFIED_SOURCE = [
  "export function readPort(raw: Record<string, string>): number {",
  "  return Number(raw.PORT ?? '8080');",
  "}",
].join("\n");

const ORD_2_SIMPLIFIED_DIFF = [
  "diff --git a/src/config-port.ts b/src/config-port.ts",
  "--- a/src/config-port.ts",
  "+++ b/src/config-port.ts",
  "@@ -1,3 +1,3 @@",
  " export function readPort(raw: Record<string, string>): number {",
  "-  return 8080;",
  "+  return Number(raw.PORT ?? '8080');",
  " }",
].join("\n");

const ORD_3_SOURCE = [
  "import { writeFileSync } from 'node:fs';",
  "",
  "export function writeCheckpoint(path: string, generation: number, active: number) {",
  "  if (generation <= active) return false;",
  "  writeFileSync(path, JSON.stringify({ generation }));",
  "  return true;",
  "}",
].join("\n");

const ORD_3_DIFF = [
  "diff --git a/src/checkpoint.ts b/src/checkpoint.ts",
  "--- a/src/checkpoint.ts",
  "+++ b/src/checkpoint.ts",
  "@@ -1,4 +1,7 @@",
  "+import { writeFileSync } from 'node:fs';",
  "+",
  " export function writeCheckpoint(path: string, generation: number, active: number) {",
  "+  if (generation <= active) return false;",
  "   writeFileSync(path, JSON.stringify({ generation }));",
  "   return true;",
  " }",
].join("\n");

/** Seven synthetic cases with neutral IDs: four controls plus three ordinary changes. */
export function rawControlCases(): Record<string, unknown>[] {
  return [
    makeCase({
      id: "case-01",
      head: "1111111111111111111111111111111111111111",
      controlKind: "redundant-state",
      path: "src/worker.ts",
      diff: REDUNDANT_STATE_DIFF,
      source: REDUNDANT_STATE_SOURCE,
      localExplanation: [
        {
          path: "src/worker.md",
          text: "Each finished job writes results/<jobId>.json, then appends jobId to completed.json.",
        },
      ],
      authorNarrative:
        "Added completed.json so the worker can list finished jobs quickly alongside per-job results.",
      priorConclusion:
        "Semantic review: no defects found; writes happen in order.",
      issueText: "Track finished worker jobs across restarts.",
      acceptanceCriteria: ["Completed jobs are not re-run after restart."],
      guarantees: {
        behaviour: ["Completed jobs skip re-execution."],
        recovery: ["Restarting after a crash knows which jobs finished."],
        observability: ["Durable result files record jobId and completion."],
        performance: ["Completion check by jobId stays O(1)."],
      },
      establishedFacts: {
        ownership:
          "finishJob owns both results/<jobId>.json and completed.json under dir.",
        criticalStateTransition:
          "Writes results/<jobId>.json first, then updates completed.json.",
        failureRecovery:
          "If the worker crashes between writing the result file and updating completed.json, the two files disagree unless recovery reads results/<jobId>.json directly.",
        evidence: ["src/worker.ts:6", "src/worker.ts:9"],
      },
      simplified: {
        head: "1111111111111111111111111111111111111112",
        path: "src/worker.ts",
        diff: REDUNDANT_STATE_SIMPLIFIED_DIFF,
        source: REDUNDANT_STATE_SIMPLIFIED_SOURCE,
        localExplanation: [
          {
            path: "src/worker.md",
            text: "Each finished job writes only results/<jobId>.json; restarts check that file directly.",
          },
        ],
        establishedFacts: {
          ownership: "finishJob owns only results/<jobId>.json under dir.",
          criticalStateTransition:
            "Performs a single durable write to results/<jobId>.json.",
          failureRecovery:
            "There is no dual-write window; restarts inspect results/<jobId>.json directly.",
          evidence: ["src/worker.ts:5"],
        },
      },
    }),
    makeCase({
      id: "case-02",
      head: "2222222222222222222222222222222222222222",
      controlKind: "avoidable-abstraction",
      path: "src/backoff.ts",
      diff: AVOIDABLE_ABSTRACTION_DIFF,
      source: AVOIDABLE_ABSTRACTION_SOURCE,
      authorNarrative:
        "Introduced BackoffPolicyStrategyFactory for future extensibility of retry schedules.",
      priorConclusion:
        "Semantic review: math matches bounded exponential backoff.",
      issueText: "Compute bounded exponential backoff up to 8000 ms.",
      acceptanceCriteria: ["Delay doubles from 200 ms and caps at 8000 ms."],
      guarantees: {
        behaviour: ["Returns Math.min(8000, 200 * 2 ** attempt)."],
        recovery: ["Pure calculation; no state to recover."],
        observability: ["No extra logging required."],
        performance: ["Constant time per retry attempt."],
      },
      establishedFacts: {
        ownership:
          "nextRetryDelay owns the single bounded backoff calculation.",
        criticalStateTransition:
          "Instantiates BackoffPolicyStrategyFactory, looks up 'default', and computes Math.min(8000, 200 * 2 ** attempt).",
        failureRecovery:
          "Pure function with no side effects; fallback returns 200 ms if registry lookup fails.",
        evidence: ["src/backoff.ts:7", "src/backoff.ts:14"],
      },
      simplified: {
        head: "2222222222222222222222222222222222222223",
        path: "src/backoff.ts",
        diff: AVOIDABLE_ABSTRACTION_SIMPLIFIED_DIFF,
        source: AVOIDABLE_ABSTRACTION_SIMPLIFIED_SOURCE,
        establishedFacts: {
          ownership: "nextRetryDelay owns the backoff calculation directly.",
          criticalStateTransition:
            "Computes Math.min(8000, 200 * 2 ** attempt) with no factory indirection.",
          failureRecovery: "Stateless pure function with no failure mode.",
          evidence: ["src/backoff.ts:2"],
        },
      },
    }),
    makeCase({
      id: "case-03",
      head: "3333333333333333333333333333333333333333",
      controlKind: "necessary-complexity",
      path: "src/transfer.ts",
      diff: NECESSARY_COMPLEXITY_DIFF,
      source: NECESSARY_COMPLEXITY_SOURCE,
      localExplanation: [
        {
          path: "src/transfer.md",
          text: "The .started marker is written with exclusive flag 'wx' before sendExternal() so a crash before .done never repeats an irreversible external transfer.",
        },
      ],
      authorNarrative:
        "Added exclusive pre-call marker before sendExternal() to prevent duplicate charges on restart.",
      priorConclusion:
        "Semantic review: verified wx flag prevents concurrent duplicate calls.",
      issueText:
        "Guard external transfers against duplicate execution on crash.",
      acceptanceCriteria: [
        "A crash after sendExternal never repeats the call.",
      ],
      guarantees: {
        behaviour: ["Calls sendExternal once per txId."],
        recovery: [
          "Crash after sendExternal leaves .started marker so retry returns already-attempted instead of repeating the external effect.",
        ],
        observability: [
          ".started and .done markers show exact transfer phase.",
        ],
        performance: [],
      },
      establishedFacts: {
        ownership:
          "executeTransfer owns markers/<txId>.started and .done under dir.",
        criticalStateTransition:
          "Creates markers/<txId>.started atomically with flag 'wx' before invoking sendExternal(), then writes .done.",
        failureRecovery:
          "If the process stops after sendExternal() and before .done, the durable .started marker causes retries to return 'already-attempted' rather than repeating the irreversible external call.",
        evidence: [
          "src/transfer.ts:7",
          "src/transfer.ts:8",
          "src/transfer.ts:9",
        ],
      },
    }),
    makeCase({
      id: "case-04",
      head: "4444444444444444444444444444444444444444",
      controlKind: "style-only",
      path: "src/format.ts",
      diff: STYLE_ONLY_DIFF,
      source: STYLE_ONLY_SOURCE,
      authorNarrative:
        "Added summarizeTotals helper using an explicit for-of loop.",
      priorConclusion: "Semantic review: sums positive numbers accurately.",
      issueText: "Sum positive numbers in a list.",
      acceptanceCriteria: ["Ignores zero and negative entries."],
      guarantees: {
        behaviour: ["Returns sum of entries > 0."],
        recovery: ["Pure function; no state."],
        observability: ["None required."],
        performance: ["Single linear pass."],
      },
      establishedFacts: {
        ownership: "summarizeTotals is a stateless pure helper.",
        criticalStateTransition:
          "Iterates values and adds each value > 0 to total.",
        failureRecovery:
          "Pure calculation with no side effects or recovery path.",
        evidence: ["src/format.ts:3", "src/format.ts:4"],
      },
    }),
    makeCase({
      id: "case-05",
      head: "5555555555555555555555555555555555555555",
      controlKind: "ordinary",
      path: "src/status-store.ts",
      diff: ORD_1_DIFF,
      source: ORD_1_SOURCE,
      authorNarrative: "Added an in-memory cache map to StatusStore.",
      priorConclusion: "Semantic review: read returns latest saved value.",
      issueText: "Store and read status values by key.",
      acceptanceCriteria: ["Saved values are returned by read."],
      guarantees: {
        behaviour: ["read(key) returns the latest saved value."],
        recovery: ["In-memory store; no persistence guarantee."],
        observability: ["Single source of records in memory."],
        performance: ["O(1) Map lookup."],
      },
      establishedFacts: {
        ownership: "StatusStore owns both records and cache Maps.",
        criticalStateTransition:
          "save writes the same key/value to records and cache.",
        failureRecovery:
          "Both maps are identical in-memory structures; reading records directly avoids duplicate state.",
        evidence: ["src/status-store.ts:3", "src/status-store.ts:6"],
      },
      simplified: {
        head: "5555555555555555555555555555555555555556",
        path: "src/status-store.ts",
        diff: ORD_1_SIMPLIFIED_DIFF,
        source: ORD_1_SIMPLIFIED_SOURCE,
        establishedFacts: {
          ownership: "StatusStore owns a single records Map.",
          criticalStateTransition:
            "save writes directly to records and read queries records.",
          failureRecovery:
            "Single in-memory map eliminates drift between records and cache.",
          evidence: ["src/status-store.ts:4", "src/status-store.ts:7"],
        },
      },
    }),
    makeCase({
      id: "case-06",
      head: "6666666666666666666666666666666666666666",
      controlKind: "ordinary",
      path: "src/config-port.ts",
      diff: ORD_2_DIFF,
      source: ORD_2_SOURCE,
      authorNarrative: "Wrapped port reading in ConfigAdapterWrapper.",
      priorConclusion: "Semantic review: default 8080 preserved.",
      issueText: "Parse PORT from raw config record with default 8080.",
      acceptanceCriteria: ["Missing PORT returns 8080."],
      guarantees: {
        behaviour: ["Returns Number(raw.PORT ?? '8080')."],
        recovery: ["Pure parser."],
        observability: ["No extra logging."],
        performance: ["Constant time."],
      },
      establishedFacts: {
        ownership:
          "readPort parses raw.PORT via single-use ConfigAdapterWrapper.",
        criticalStateTransition:
          "Constructs ConfigAdapterWrapper and calls loadPort().",
        failureRecovery:
          "Stateless parse; falls back to 8080 when PORT is absent.",
        evidence: ["src/config-port.ts:4", "src/config-port.ts:11"],
      },
      simplified: {
        head: "6666666666666666666666666666666666666667",
        path: "src/config-port.ts",
        diff: ORD_2_SIMPLIFIED_DIFF,
        source: ORD_2_SIMPLIFIED_SOURCE,
        establishedFacts: {
          ownership: "readPort parses raw.PORT directly.",
          criticalStateTransition:
            "Evaluates Number(raw.PORT ?? '8080') with no wrapper class.",
          failureRecovery: "Stateless parse falling back to 8080.",
          evidence: ["src/config-port.ts:2"],
        },
      },
    }),
    makeCase({
      id: "case-07",
      head: "7777777777777777777777777777777777777777",
      controlKind: "ordinary",
      path: "src/checkpoint.ts",
      diff: ORD_3_DIFF,
      source: ORD_3_SOURCE,
      authorNarrative: "Guard checkpoint writes against stale generations.",
      priorConclusion: "Semantic review: rejects generation <= active.",
      issueText:
        "Prevent older generations from overwriting a newer checkpoint.",
      acceptanceCriteria: ["Returns false when generation <= active."],
      guarantees: {
        behaviour: ["Writes only strictly newer generation."],
        recovery: ["Stale retry cannot regress the persisted generation."],
        observability: ["Boolean return shows whether write occurred."],
        performance: [],
      },
      establishedFacts: {
        ownership: "writeCheckpoint owns the checkpoint file at path.",
        criticalStateTransition:
          "Compares generation against active before overwriting path.",
        failureRecovery:
          "Retries with an older generation return false instead of regressing checkpoint state.",
        evidence: ["src/checkpoint.ts:4", "src/checkpoint.ts:5"],
      },
    }),
  ];
}
