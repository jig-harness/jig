// One process that has the SQLite recovery log open. It reports each thing it
// did on a line of its own, so a test knows what was acknowledged before a kill.
import { createHash } from "node:crypto";
import { appendFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCheckpoint,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  type RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { decision, FixtureRequestError, initialFence } from "./fixture.ts";

/** A line of this process's output. */
export interface Report {
  readonly ready?: number;
  readonly acknowledged?: number;
  readonly atMs?: number;
  readonly refused?: string;
  readonly fault?: string;
  readonly signed?: boolean;
}

const say = (report: Report) => writeSync(1, `${JSON.stringify(report)}\n`);
const nowMs = () => performance.timeOrigin + performance.now();
const onFault = ({ code }: RecoveryLogFault) => say({ fault: code });

export function entry(
  opId: string,
  previous: RecoveryCheckpoint,
  fence = initialFence,
) {
  const request = decision(opId, previous);
  return { ...request, ...fence, payload: Uint8Array.from(request.payload) };
}

export function evidenceOf(objectId: string, bytes: Uint8Array) {
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  return { objectId, revision: 1, digest, bytes };
}

export async function readHead(
  log: Pick<HostedRecoveryLog, "readTail">,
  fence = initialFence,
) {
  const tail = await log.readTail({
    ...fence,
    partition: "work",
    localHead: EMPTY_RECOVERY_CHECKPOINT,
  });
  if (!tail.ok) throw new FixtureRequestError(tail.code);
  return tail.value.head;
}

/** Append until the log refuses, and then try to sign. */
async function serve(
  path: string,
  change: (count: number) => Partial<AppendRecoveryEntry>,
) {
  using log = openSqliteRecoveryLog(path, { onFault });
  let head = await readHead(log);
  say({ ready: head.seq });
  for (;;) {
    const request: AppendRecoveryEntry = {
      ...entry(crypto.randomUUID(), head),
      ...change(head.seq),
    };
    const appended = await log.append(request);
    if (!appended.ok) {
      say({ refused: appended.code });
      break;
    }
    head = appended.value;
    say({ acknowledged: head.seq, atMs: nowMs() });
    if (request.evidence) {
      const { objectId } = request.evidence;
      await log.purgeEvidence(initialFence, { objectId, throughRevision: 1 });
    }
  }
  const signature = await log.withCurrentFence(initialFence, () => true);
  say({ signed: signature.ok });
}

/** Move the fence and serve, as the start of a Hub does. */
async function restart(path: string) {
  using coordinator = openSqliteRecoveryCoordinator(path, { onFault });
  using log = openSqliteRecoveryLog(path, { onFault });
  const before = await coordinator.readCoordinator(initialFence.instanceId);
  if (!before.ok) throw new FixtureRequestError(before.code);
  const moved = await coordinator.advanceFence(before.value, "reconcile");
  if (moved.ok) await log.recordRun(moved.value, null);
  const fence = moved.ok ? moved.value : before.value;
  const signature = await log.withCurrentFence(fence, () => true);
  say({ signed: moved.ok && signature.ok });
  if (signature.ok) say({ ready: (await readHead(log, fence)).seq });
}

const commands: Record<string, (path: string) => unknown> = {
  append: (path) => serve(path, () => ({})),
  /** Every purge moves about two megabytes into the main file. */
  purge: (path) =>
    serve(path, (count) => ({
      evidence: evidenceOf(`object-${count}`, new Uint8Array(2 ** 21).fill(7)),
    })),
  create: (path) => createSqliteRecoveryLog(path, "hub", ["work"]),
  async read(path) {
    using log = openSqliteRecoveryLog(path);
    say({ ready: (await readHead(log)).seq });
  },
  /** Fill a small file system, start again while it is full and once more
   * after space was freed. */
  async full(directory) {
    const path = join(directory, "log.sqlite");
    const ballast = join(directory, "ballast");
    // Over half of it: the main file grows by what the write-ahead log holds.
    writeFileSync(ballast, new Uint8Array(3_500_000));
    createSqliteRecoveryLog(path, "hub", ["work"]);
    await serve(path, (count) => {
      const payload = new Uint8Array(20_000).fill(count);
      return { payload, payloadDigest: evidenceOf("", payload).digest };
    });
    // One entry did not fit. Leave no room for a smaller write either.
    const rest = join(directory, "rest");
    try {
      for (;;) appendFileSync(rest, new Uint8Array(4096));
    } catch {
      await restart(path);
    }
    rmSync(rest);
    rmSync(ballast);
    await restart(path);
  },
};

if (import.meta.main) {
  const [command = "", path = ""] = process.argv.slice(2);
  await commands[command]?.(path);
}
