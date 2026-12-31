import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { evidenceRefsOf } from "../../../packages/hub/src/recovery-log/evidence-list.ts";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryEvidence,
  type RecoveryFence,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { openPostgresRecoveryLog } from "../../../packages/hub/src/recovery-log/postgres.ts";
import { openSqliteRecoveryLog } from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { encodeDecision } from "../../../packages/hub/src/storage/recover.ts";
import { HubFixtureError } from "../hub-server-data.ts";

function buildFive(batch: number): readonly RecoveryEvidence[] {
  return Array.from({ length: 5 }, (_, index) => {
    const bytes = new TextEncoder().encode(
      `batch-${batch}-question-${index + 1}-${"x".repeat(512)}`,
    );
    return {
      objectId: `ask:b${batch}:q${index + 1}`,
      revision: 1,
      digest: digestBytes(bytes),
      bytes,
    };
  });
}

function parseKillArgs(argv: readonly string[]) {
  return {
    mode: argv[2],
    target: argv[3] ?? "",
    copyPath: argv[4] || undefined,
    startSeq: Number(argv[5] ?? "0"),
    startDigest: argv[6] || EMPTY_RECOVERY_CHECKPOINT.digest,
    startOpId: argv[7] || null,
    fence: {
      instanceId: argv[12] || "hub",
      coordinatorFenceToken: Number(argv[8] ?? "1"),
      recoveryEpoch: Number(argv[9] ?? "0"),
    } satisfies RecoveryFence,
    count: Number(argv[10] ?? "40"),
    batchStart: Number(argv[11] ?? "1"),
  };
}

/** On a fast disk a whole SQLite write takes a millisecond or two, less than a
 * timer can divide. A wait before each statement lets a kill fall between any
 * two of them. */
function spaceStatements(ms: number) {
  const { run } = Database.prototype;
  Database.prototype.run = function (this: Database, ...args) {
    Bun.sleepSync(ms);
    return run.apply(this, args);
  };
}

function openTargetLog(
  mode: string | undefined,
  target: string,
  copyPath: string | undefined,
): { log: HostedRecoveryLog; close: () => Promise<void> | void } {
  if (mode === "sqlite") {
    spaceStatements(3);
    const opened = openSqliteRecoveryLog(
      target,
      copyPath ? { copyPath } : undefined,
    );
    return { log: opened, close: () => opened[Symbol.dispose]() };
  }
  if (mode === "postgres") {
    const opened = openPostgresRecoveryLog(target, { timeoutMs: 10_000 });
    return { log: opened, close: () => opened.close() };
  }
  throw new HubFixtureError(`unknown mode: ${String(mode)}`);
}

async function run() {
  const args = parseKillArgs(process.argv);
  const { log, close } = openTargetLog(args.mode, args.target, args.copyPath);
  let head = { seq: args.startSeq, digest: args.startDigest };
  let prevOpId = args.startOpId;
  try {
    for (let i = 0; i < args.count; i += 1) {
      const batch = args.batchStart + i;
      const items = buildFive(batch);
      const opId = `kill-${batch}-${randomUUID()}`;
      const payload = new TextEncoder().encode("[]");
      const request: AppendRecoveryEntry = {
        ...args.fence,
        partition: "work",
        expectedPrevSeq: head.seq,
        expectedPrevDigest: head.digest,
        version: 1,
        opId,
        retryKey: null,
        payloadDigest: digestBytes(payload),
        payload,
        decidedTransition: encodeDecision({
          serial: head.seq + 1,
          opId: prevOpId,
          evidence: evidenceRefsOf(items),
        }),
        evidenceList: items,
      };
      process.stdout.write(
        `${JSON.stringify({ trying: batch, opId, keys: items.map((e) => e.objectId) })}\n`,
      );
      const startedAt = performance.now();
      const appended = await log.append(request);
      const ms = performance.now() - startedAt;
      if (!appended.ok) {
        process.stdout.write(
          `${JSON.stringify({ refused: batch, code: appended.code })}\n`,
        );
        return;
      }
      head = appended.value;
      prevOpId = opId;
      process.stdout.write(
        `${JSON.stringify({ committed: batch, ms, seq: head.seq, opId, keys: items.map((e) => e.objectId) })}\n`,
      );
    }
  } finally {
    await close();
  }
}

if (import.meta.main) await run();
