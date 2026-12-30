// Scope: shared helpers for testing recovery-log entries that carry up to five
// independently erasable texts (`sqlite-redo-v2`) across SQLite and PostgreSQL.
import { expect } from "bun:test";
import { fileURLToPath } from "node:url";
import { evidenceRefsOf } from "../../../packages/hub/src/recovery-log/evidence-list.ts";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryEvidence,
  type RecoveryFailureCode,
  type RecoveryFence,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { canonicalJson } from "../../../packages/hub/src/storage/records.ts";
import { encodeDecision } from "../../../packages/hub/src/storage/recover.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { change } from "./newer-entry.ts";

const killWorker = fileURLToPath(
  new URL("./multi-evidence-kill-process.ts", import.meta.url),
);

export const PARTITIONS = ["directory", "work"] as const;

export function itemAt<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) {
    throw new HubFixtureError(`missing item at index ${index}`);
  }
  return value;
}

export function lastEntryOf<T>(items: readonly T[]): T {
  const value = items.at(-1);
  if (value === undefined) {
    throw new HubFixtureError("expected at least one entry");
  }
  return value;
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HubFixtureError("expected JSON object");
  }
  return Object.fromEntries(Object.entries(parsed));
}

export function readSerial(decidedTransition: string): number {
  const serial = parseJsonObject(decidedTransition).serial;
  if (typeof serial !== "number") {
    throw new HubFixtureError("missing numeric serial in decidedTransition");
  }
  return serial;
}

export function makeText(
  objectId: string,
  text: string,
  revision = 1,
): RecoveryEvidence {
  const bytes = new TextEncoder().encode(text);
  return { objectId, revision, digest: digestBytes(bytes), bytes };
}

export function makeBatch(prefix: string, count: number): RecoveryEvidence[] {
  return Array.from({ length: count }, (_, i) =>
    makeText(`${prefix}:q${i + 1}`, `secret-wording-${prefix}-${i + 1}`),
  );
}

export function v2Transition(
  serial: number,
  prevOpId: string | null,
  items: readonly RecoveryEvidence[],
): string {
  return encodeDecision({
    serial,
    opId: prevOpId,
    evidence: evidenceRefsOf(items),
  });
}

export function v1Transition(serial: number, prevOpId: string | null): string {
  return encodeDecision({ serial, opId: prevOpId });
}

export function emptyPayload(): Uint8Array {
  return new TextEncoder().encode("[]");
}

export function eventPayload(entity: string, revision = 1): Uint8Array {
  const row = change("event_record", [
    "work",
    "topic-event",
    entity,
    revision,
    "topic:1",
    1_700_000_000_000,
    canonicalJson({ version: 1, kind: "batch", entity }),
  ]);
  return new TextEncoder().encode(canonicalJson([row]));
}

export interface AppendEvidenceExtra {
  readonly evidence?: RecoveryEvidence;
  readonly evidenceList?: readonly RecoveryEvidence[];
}

export function appendInput(
  fence: RecoveryFence,
  head: RecoveryCheckpoint,
  opId: string,
  decidedTransition: string,
  payload: Uint8Array,
  extra: AppendEvidenceExtra = {},
): AppendRecoveryEntry {
  return {
    ...fence,
    partition: "work",
    expectedPrevSeq: head.seq,
    expectedPrevDigest: head.digest,
    version: 1,
    opId,
    retryKey: null,
    payloadDigest: digestBytes(payload),
    payload,
    decidedTransition,
    ...extra,
  };
}

export function accepted<T>(
  result: { ok: true; value: T } | { ok: false; code: string },
): T {
  if (!result.ok) throw new HubFixtureError(`expected ok, got ${result.code}`);
  return result.value;
}

export function sampleInboxMessage(key: string, text: string) {
  return {
    sender: "agent-1",
    idempotencyKey: key,
    maxPerHour: 10,
    verify: () => true,
    terms: {
      repoId: "org/repo",
      workId: null,
      kind: "message" as const,
      text,
      dueAtMs: null,
      frees: null,
      device: null,
      answerWhere: null,
    },
  };
}

export function refusalCases(
  fence: RecoveryFence,
  prefix: string,
): readonly [string, AppendRecoveryEntry, RecoveryFailureCode][] {
  const five = makeBatch(`${prefix}ok`, 5);
  const first = itemAt(five, 0);
  const second = itemAt(five, 1);
  const fifth = itemAt(five, 4);
  const six = makeBatch(`${prefix}six`, 6);
  const payload = emptyPayload();
  const rev2 = makeText(first.objectId, "second-rev", 2);
  const sparse: RecoveryEvidence[] = [first, second];
  delete sparse[1];
  const badDigest = [
    ...five.slice(0, 4),
    { ...fifth, bytes: new TextEncoder().encode("wrong-bytes") },
  ];
  return [
    [
      "sixth text",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-6`,
        v2Transition(1, null, six),
        payload,
        { evidenceList: six },
      ),
      "invalid-input",
    ],
    [
      "repeated (objectId, revision)",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-dup`,
        v2Transition(1, null, [first, first]),
        payload,
        { evidenceList: [first, first] },
      ),
      "invalid-input",
    ],
    [
      "repeated objectId at different revisions",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-dup2`,
        v2Transition(1, null, [first, rev2]),
        payload,
        { evidenceList: [first, rev2] },
      ),
      "invalid-input",
    ],
    [
      "missing text (manifest names 5, list supplies 4)",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-miss1`,
        v2Transition(1, null, five),
        payload,
        { evidenceList: five.slice(0, 4) },
      ),
      "payload-missing",
    ],
    [
      "missing text (manifest names 5, evidenceList omitted)",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-missall`,
        v2Transition(1, null, five),
        payload,
      ),
      "payload-missing",
    ],
    [
      "missing text (sparse array hole)",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-sparse`,
        v2Transition(1, null, five.slice(0, 2)),
        payload,
        { evidenceList: sparse },
      ),
      "invalid-input",
    ],
    [
      "empty evidenceList",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-empty`,
        v1Transition(1, null),
        payload,
        { evidenceList: [] },
      ),
      "invalid-input",
    ],
    [
      "evidenceList without manifest in decidedTransition",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-noman`,
        v1Transition(1, null),
        payload,
        { evidenceList: five },
      ),
      "invalid-input",
    ],
    [
      "both single evidence and evidenceList",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-both`,
        v2Transition(1, null, five),
        payload,
        { evidence: first, evidenceList: five },
      ),
      "invalid-input",
    ],
    [
      "sqlite-redo-v1 carrying an evidence field",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-v1ev`,
        canonicalJson({
          kind: "sqlite-redo-v1",
          opId: null,
          serial: 1,
          evidence: [
            {
              objectId: first.objectId,
              revision: 1,
              digest: first.digest,
            },
          ],
        }),
        payload,
        { evidenceList: [first] },
      ),
      "invalid-input",
    ],
    [
      "bad digest on 1 of 5",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-bad`,
        v2Transition(1, null, five),
        payload,
        { evidenceList: badDigest },
      ),
      "payload-digest-mismatch",
    ],
    [
      "uppercase digest in list",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-upper`,
        v2Transition(1, null, [first]),
        payload,
        { evidenceList: [{ ...first, digest: first.digest.toUpperCase() }] },
      ),
      "invalid-input",
    ],
    [
      "empty objectId",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-emptyid`,
        v2Transition(1, null, [first]),
        payload,
        { evidenceList: [{ ...first, objectId: "" }] },
      ),
      "invalid-input",
    ],
    [
      "lone surrogate in objectId",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-surr`,
        v2Transition(1, null, [first]),
        payload,
        { evidenceList: [{ ...first, objectId: "a\ud800" }] },
      ),
      "invalid-input",
    ],
    [
      "NUL byte in objectId",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-nul`,
        v2Transition(1, null, [first]),
        payload,
        { evidenceList: [{ ...first, objectId: "a\0b" }] },
      ),
      "invalid-input",
    ],
    [
      "objectId over 1024 ASCII bytes",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-longid`,
        v2Transition(1, null, [makeText("n".repeat(1025), "too-long")]),
        payload,
        { evidenceList: [makeText("n".repeat(1025), "too-long")] },
      ),
      "invalid-input",
    ],
    [
      "objectId over 1024 UTF-8 bytes",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-longutf8`,
        v2Transition(1, null, [
          makeText("\u20ac".repeat(342), "too-long-utf8"),
        ]),
        payload,
        { evidenceList: [makeText("\u20ac".repeat(342), "too-long-utf8")] },
      ),
      "invalid-input",
    ],
    [
      "revision 0",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-rev0`,
        v2Transition(1, null, [first]),
        payload,
        { evidenceList: [{ ...first, revision: 0 }] },
      ),
      "invalid-input",
    ],
    [
      "non-integer revision",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-revfloat`,
        v2Transition(1, null, [first]),
        payload,
        { evidenceList: [{ ...first, revision: 1.5 }] },
      ),
      "invalid-input",
    ],
    [
      "bytes is a string",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-strbytes`,
        v2Transition(1, null, [first]),
        payload,
        {
          evidenceList: [
            { ...first, bytes: "abc" } as unknown as RecoveryEvidence,
          ],
        },
      ),
      "invalid-input",
    ],
    [
      "evidenceList is not an array",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-nonarr`,
        v2Transition(1, null, [first]),
        payload,
        {
          evidenceList: {
            length: 1,
            0: first,
          } as unknown as readonly RecoveryEvidence[],
        },
      ),
      "invalid-input",
    ],
    [
      "manifest ref digest disagrees with list item",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-refdig`,
        v2Transition(1, null, [{ ...first, digest: second.digest }]),
        payload,
        { evidenceList: [first] },
      ),
      "payload-digest-mismatch",
    ],
    [
      "manifest names 4, list supplies 5",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-extraitem`,
        v2Transition(1, null, five.slice(0, 4)),
        payload,
        { evidenceList: five },
      ),
      "invalid-input",
    ],
    [
      "manifest and list in different order",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-order`,
        v2Transition(1, null, [second, first]),
        payload,
        { evidenceList: [first, second] },
      ),
      "invalid-input",
    ],
    [
      "v2 manifest with single evidence and no evidenceList",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-v2single`,
        v2Transition(1, null, [first]),
        payload,
        { evidence: first },
      ),
      "invalid-input",
    ],
    [
      "single evidence with bad digest",
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        `${prefix}-singlebad`,
        v1Transition(1, null),
        payload,
        {
          evidence: {
            ...first,
            bytes: new TextEncoder().encode("tampered-single"),
          },
        },
      ),
      "payload-digest-mismatch",
    ],
  ];
}

function parseKillMessage(line: string): {
  trying?: number;
  committed?: number;
  keys?: string[];
} {
  const obj = parseJsonObject(line);
  const out: { trying?: number; committed?: number; keys?: string[] } = {};
  if (typeof obj.trying === "number") out.trying = obj.trying;
  if (typeof obj.committed === "number") out.committed = obj.committed;
  if (
    Array.isArray(obj.keys) &&
    obj.keys.every((k): k is string => typeof k === "string")
  ) {
    out.keys = obj.keys;
  }
  return out;
}

function applyKillLine(
  line: string,
  tried: Map<number, readonly string[]>,
  committed: Set<number>,
  killAfter: number,
  alreadyKilled: boolean,
  onKill: () => void,
): boolean {
  if (!line.trim()) return alreadyKilled;
  const msg = parseKillMessage(line);
  let killed = alreadyKilled;
  if (msg.trying !== undefined && msg.keys) {
    tried.set(msg.trying, msg.keys);
    if (!killed && tried.size >= killAfter) {
      killed = true;
      onKill();
    }
  }
  if (msg.committed !== undefined) committed.add(msg.committed);
  return killed;
}

async function runOneKillRound(cmd: string[], killAfter: number) {
  const tried = new Map<number, readonly string[]>();
  const committed = new Set<number>();
  const child = Bun.spawn({
    cmd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let killed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        killed = applyKillLine(line, tried, committed, killAfter, killed, () =>
          child.kill("SIGKILL"),
        );
      }
    }
  } finally {
    reader.releaseLock();
  }
  await child.exited;
  return { tried, committed, killed };
}

export async function runKillRounds(
  mode: "sqlite" | "postgres",
  target: string,
  copyPath: string | undefined,
  inspectBatch: (keys: readonly string[]) => Promise<number>,
  readHead: () => Promise<{
    head: RecoveryCheckpoint;
    opId: string | null;
    fence: RecoveryFence;
  }>,
  rounds: number,
) {
  let batchNo = 1;
  let totalCommitted = 0;
  let killedInFlight = 0;
  for (let round = 0; round < rounds; round += 1) {
    const state = await readHead();
    const cmd = [
      process.execPath,
      killWorker,
      mode,
      target,
      copyPath ?? "",
      String(state.head.seq),
      state.head.digest,
      state.opId ?? "",
      String(state.fence.coordinatorFenceToken),
      String(state.fence.recoveryEpoch),
      "20",
      String(batchNo),
      state.fence.instanceId,
    ];
    const { tried, committed, killed } = await runOneKillRound(
      cmd,
      1 + (round % 3),
    );
    if (killed) killedInFlight += 1;
    for (const [b, keys] of tried) {
      const present = await inspectBatch(keys);
      // Five or none — NEVER 1, 2, 3 or 4.
      expect(present === 0 || present === 5).toBe(true);
      if (committed.has(b)) expect(present).toBe(5);
      if (present === 5) totalCommitted += 1;
    }
    batchNo += tried.size + 1;
  }
  expect(killedInFlight).toBe(rounds);
  return { totalCommitted, killedInFlight };
}
