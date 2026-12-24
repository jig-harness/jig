/**
 * `drives.ts --stop` for a level-1 loop, which holds a session lease and no
 * driver lock: a mailbox `stop` addressed to the loop's own generation, and a
 * bounded wait to witness that process exit. The loop acts on it at its
 * next round boundary, so a round in progress is finished, never killed.
 */
import {
  sleep,
  testPacing,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { isAlive } from "../../../../../../../plugin/shared/liveness.ts";
import type { Lease } from "../state/lease.ts";
import { localLedgerPending } from "./ledger-recovery.ts";
import { localLoop } from "../state/local-loops.ts";
import { appendDirective } from "../state/mailbox.ts";

/** Longer than the loop's own 30-second poll, so a waiting loop is seen to stop. */
const STOP_WAIT_SEC = 45;

/** Stop the level-1 loop on `pr`; its exit code for `--stop`, or `null` when no local loop can be targeted. */
export async function stopLocalLoop(
  stateDir: string,
  pr: string,
  expectStarted: string,
  reason: string,
): Promise<number | null> {
  const loop = localLoop(stateDir, pr);
  if (loop === null || (await exited(loop.lease))) return null;
  const { lease, generation, mailbox } = loop;
  if (expectStarted !== "" && lease.startedAt !== expectStarted) {
    console.log(
      `PR #${pr} is held by a local loop started ${lease.startedAt}, not ${expectStarted} — not stopping it.`,
    );
    return 3;
  }
  const sent = await appendDirective(mailbox, pr, "drives.ts --stop", "stop", {
    generation,
    now: true,
    ...(reason === "" ? {} : { body: reason }),
  });
  console.log(
    `requested stop of local loop pid ${lease.pid} (generation ${generation}, directive ${sent.id}) — it stops at its next round boundary…`,
  );
  const waitSec = testPacing("DRIVE_PR_STOP_GRACE_SEC", STOP_WAIT_SEC, 1);
  const deadline = currentMs() + waitSec * 1000;
  for (;;) {
    if (await exited(lease)) {
      console.log(`stopped: local loop pid ${lease.pid} exited.`);
      if (localLedgerPending(stateDir, pr, generation)) {
        console.log(
          "The local loop exited and its terminal ledger write is still owed.",
        );
        return 1;
      }
      return 0;
    }
    if (currentMs() >= deadline) break;
    await sleep(0.25);
  }
  console.log(
    `local loop pid ${lease.pid} is still in a round after ${waitSec}s; the stop is recorded and ends it when that round does.`,
  );
  return 1;
}

async function exited(lease: Lease): Promise<boolean> {
  const verdict = await isAlive(lease);
  return verdict.ok && verdict.value.state === "dead";
}
