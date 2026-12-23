// Measure the 95th percentile of an append with a synchronous recovery copy.
// Give two directories, ideally on two physical disks. Each must be private to
// the account that runs this, with no group or other write access.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type AppendRecoveryEntry,
  type RecoveryCheckpoint,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";

function entry(
  opId: string,
  previous: RecoveryCheckpoint,
): AppendRecoveryEntry {
  const payload = new TextEncoder().encode(opId);
  return {
    instanceId: "hub",
    coordinatorFenceToken: 1,
    recoveryEpoch: 0,
    partition: "work",
    expectedPrevSeq: previous.seq,
    expectedPrevDigest: previous.digest,
    version: 1,
    opId,
    retryKey: null,
    payloadDigest: `sha256:${createHash("sha256").update(payload).digest("hex")}`,
    payload,
    decidedTransition: JSON.stringify({ opId, state: "recorded" }),
  };
}

function percentile(samples: readonly number[], fraction: number) {
  const ordered = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(fraction * ordered.length));
  return ordered[rank - 1] ?? 0;
}

async function main() {
  const [logDirectory = "", copyDirectory = "", count = "200"] =
    process.argv.slice(2);
  if (!logDirectory || !copyDirectory) {
    console.error(
      "usage: bun tools/packages/recovery-log/append-latency.ts <log-directory> <copy-directory> [entries]",
    );
    process.exitCode = 1;
    return;
  }
  const entries = Number(count);
  if (!Number.isSafeInteger(entries) || entries < 1) {
    console.error("entries must be a positive integer");
    process.exitCode = 1;
    return;
  }
  for (const directory of [logDirectory, copyDirectory]) {
    const { uid, mode } = statSync(directory, { bigint: true });
    const account = BigInt(process.geteuid?.() ?? -1);
    if (uid !== account || mode & 0o022n) {
      console.error(`not a private directory: ${directory}`);
      process.exitCode = 1;
      return;
    }
  }
  const logRoot = mkdtempSync(
    join(realpathSync(logDirectory), "jig-append-latency-"),
  );
  const copyRoot = mkdtempSync(
    join(realpathSync(copyDirectory), "jig-append-latency-"),
  );
  const path = join(logRoot, "log.sqlite");
  const copyPath = join(copyRoot, "copy.sqlite");
  const samples: number[] = [];
  try {
    createSqliteRecoveryLog(path, "hub", ["work"]);
    createSqliteRecoveryCopy(path, copyPath);
    using log = openSqliteRecoveryLog(path, { copyPath });
    let previous = EMPTY_RECOVERY_CHECKPOINT;
    for (let i = 0; i < entries; i += 1) {
      const began = performance.now();
      const appended = await log.append(entry(randomUUID(), previous));
      const elapsed = performance.now() - began;
      if (!appended.ok) {
        console.error(`append refused: ${appended.code}`);
        process.exitCode = 1;
        return;
      }
      previous = appended.value;
      samples.push(elapsed);
    }
    if (!existsSync(copyPath)) {
      console.error("the copy is missing");
      process.exitCode = 1;
      return;
    }
    console.log(
      JSON.stringify({
        entries,
        logPath: path,
        copyPath,
        logDevice: String(statSync(path).dev),
        copyDevice: String(statSync(copyPath).dev),
        p50Ms: percentile(samples, 0.5),
        p95Ms: percentile(samples, 0.95),
        p99Ms: percentile(samples, 0.99),
      }),
    );
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(copyRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
