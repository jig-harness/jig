// Scope: shared helpers for testing recovery-log entries that carry up to five
// independently erasable texts (`sqlite-redo-v2`) across SQLite and PostgreSQL.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  evidenceRefsOf,
  parseEvidenceManifest,
} from "../../../packages/hub/src/recovery-log/evidence-list.ts";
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
  const good = v2Transition(1, null, five);
  const undecodable: readonly [string, string][] = [
    ["kind v3", good.replace("sqlite-redo-v2", "sqlite-redo-v3")],
    ["no kind", good.replace('"kind":"sqlite-redo-v2",', "")],
    ["one more field", good.replace(/\}$/, ',"zz":1}')],
    ["serial 0", good.replace('"serial":1', '"serial":0')],
    ["no opId", good.replace('"opId":null,', "")],
    ["opId with half a character", good.replace("null", '"\\ud800"')],
    ["one more space", good.replace(/\}$/, " }")],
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
    ...undecodable.map(
      ([label, decidedTransition]): [
        string,
        AppendRecoveryEntry,
        RecoveryFailureCode,
      ] => [
        `a list under a transition that no start decodes: ${label}`,
        appendInput(
          fence,
          EMPTY_RECOVERY_CHECKPOINT,
          `${prefix}-form`,
          decidedTransition,
          payload,
          { evidenceList: five },
        ),
        "invalid-input",
      ],
    ),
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

/** The log's `work` partition as one store holds it, read past the log's code. */
export interface StoredState {
  readonly store: string;
  readonly head: RecoveryCheckpoint;
  /** In the order of `seq`. */
  readonly entries: readonly (RecoveryCheckpoint & {
    readonly opId: string;
    readonly decidedTransition: string;
  })[];
  readonly texts: readonly {
    readonly objectId: string;
    readonly bytes: Uint8Array;
  }[];
}

/** Reads one SQLite log file as it stands. */
export function storedSqliteState(path: string): StoredState {
  using raw = new Database(path, { readonly: true });
  const head = raw
    .query<RecoveryCheckpoint, []>(
      "SELECT seq,digest FROM anchor_head WHERE p='work'",
    )
    .get();
  if (!head) throw new HubFixtureError(`no work head in ${path}`);
  return {
    store: path,
    head,
    entries: raw
      .query<StoredState["entries"][number], []>(
        "SELECT seq,entry_digest AS digest,op_id AS opId,decided_transition AS decidedTransition FROM recovery_entry WHERE p='work' ORDER BY seq",
      )
      .all(),
    texts: raw
      .query<StoredState["texts"][number], []>(
        "SELECT object_id AS objectId,bytes FROM recovery_evidence",
      )
      .all(),
  };
}

interface TriedBatch {
  readonly opId: string;
  readonly keys: readonly string[];
}

/** Each tried batch left its entry, the head that counts it and all five texts,
 * or nothing at all. Returns how many batches are there. */
export function expectWholeOrNothing(
  state: StoredState,
  tried: ReadonlyMap<number, TriedBatch>,
  committed: ReadonlySet<number>,
): number {
  const { store, head, entries } = state;
  const last = entries.at(-1);
  expect({ store, head }).toEqual({
    store,
    head: last
      ? { seq: last.seq, digest: last.digest }
      : EMPTY_RECOVERY_CHECKPOINT,
  });
  expect(entries.map(({ seq }) => seq)).toEqual(entries.map((_, i) => i + 1));
  let present = 0;
  for (const [batch, { opId, keys }] of tried) {
    const entry = entries.find((one) => one.opId === opId);
    const manifest = entry && parseEvidenceManifest(entry.decidedTransition);
    const named = manifest?.kind === "manifest" ? manifest.refs : [];
    const stored = keys.flatMap((key) =>
      state.texts
        .filter(({ objectId }) => objectId === key)
        .map(({ bytes }) => ({ objectId: key, digest: digestBytes(bytes) })),
    );
    expect({ store, batch, texts: stored }).toEqual({
      store,
      batch,
      texts: named.map(({ objectId, digest }) => ({ objectId, digest })),
    });
    expect({ store, batch, count: stored.length }).toEqual({
      store,
      batch,
      count: entry ? 5 : 0,
    });
    if (committed.has(batch))
      expect({ store, batch, entry: entry !== undefined }).toEqual({
        store,
        batch,
        entry: true,
      });
    if (entry) present += 1;
  }
  return present;
}

function parseKillMessage(line: string): {
  trying?: number;
  opId?: string;
  committed?: number;
  ms?: number;
  refused?: string;
  keys?: string[];
} {
  const obj = parseJsonObject(line);
  const out: ReturnType<typeof parseKillMessage> = {};
  if (typeof obj.trying === "number") out.trying = obj.trying;
  if (typeof obj.opId === "string") out.opId = obj.opId;
  if (typeof obj.committed === "number") out.committed = obj.committed;
  if (typeof obj.ms === "number") out.ms = obj.ms;
  if (typeof obj.code === "string") out.refused = obj.code;
  if (
    Array.isArray(obj.keys) &&
    obj.keys.every((k): k is string => typeof k === "string")
  ) {
    out.keys = obj.keys;
  }
  return out;
}

/** Runs the writer and kills it inside a write, from batch number `killFrom` on:
 * `share` of a write (0 to 1) after the batch was announced, by the time that
 * the write before took. A write that ends before its kill hands the kill on to
 * the next one, so a slow write before costs a batch, not the round. */
async function runOneKillRound(cmd: string[], killFrom: number, share: number) {
  const tried = new Map<number, TriedBatch>();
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
  let inFlight = false;
  let writeMs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kill = () => {
    killed = true;
    child.kill("SIGKILL");
  };
  const read = (line: string) => {
    if (!line.trim()) return;
    const msg = parseKillMessage(line);
    if (msg.refused) throw new HubFixtureError(`append: ${msg.refused}`);
    if (msg.committed !== undefined) {
      clearTimeout(timer);
      inFlight = false;
      committed.add(msg.committed);
      writeMs = msg.ms ?? 0;
    }
    if (msg.trying === undefined || !msg.keys || msg.opId === undefined) return;
    tried.set(msg.trying, { opId: msg.opId, keys: msg.keys });
    inFlight = true;
    if (tried.size >= killFrom && !killed)
      timer = setTimeout(kill, writeMs * share);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      lines.forEach(read);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  await child.exited;
  // All that the writer said is read: its last batch was announced, not done.
  return { tried, committed, hit: killed && inFlight };
}

/** The test gives up at this many rounds without a kill inside a write. */
const MISSED_ROUNDS = 5;

export async function runKillRounds(
  mode: "sqlite" | "postgres",
  target: string,
  copyPath: string | undefined,
  readStores: () => Promise<readonly StoredState[]>,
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
  let missed = 0;
  while (killedInFlight < rounds && missed < MISSED_ROUNDS) {
    const round = killedInFlight;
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
      "40",
      String(batchNo),
      state.fence.instanceId,
    ];
    const { tried, committed, hit } = await runOneKillRound(
      cmd,
      2 + (round % 3),
      (round + 0.5) / rounds,
    );
    if (hit) killedInFlight += 1;
    else missed += 1;
    const present = (await readStores()).map((state) =>
      expectWholeOrNothing(state, tried, committed),
    );
    // A log and its copy hold the same batches.
    expect(new Set(present).size).toBe(1);
    totalCommitted += itemAt(present, 0);
    batchNo += tried.size + 1;
  }
  if (missed > 0)
    console.log(`${mode}: ${missed} rounds without a kill inside a write`);
  expect(killedInFlight).toBe(rounds);
  return { totalCommitted, killedInFlight };
}
