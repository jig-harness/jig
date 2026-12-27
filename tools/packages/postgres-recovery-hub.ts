// A Hub on PostgreSQL with its recovery log in a local file. The test opens it
// here, and as a program of its own it is killed at one step of a decision.
import { MessagePort } from "node:worker_threads";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import type { HubRecoveryOptions } from "../../packages/hub/src/storage/recover.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { grant, instance } from "../design/hub-storage-fixture.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

export const KILLS = [
  "before-append",
  "after-append",
  "before-commit",
  "with-commit",
  "after-commit",
] as const;
export type Kill = (typeof KILLS)[number];

export const NOW = 200;

export async function openHub(
  url: string,
  anchor: HubRecoveryOptions["log"] & HubRecoveryOptions["coordinator"],
  options: Partial<HubRecoveryOptions> & { readonly timeoutMs?: number } = {},
) {
  const { timeoutMs = 5_000, ...rest } = options;
  const opened = await recoverPostgresStorage(
    { url, instance, timeoutMs },
    {
      log: anchor,
      coordinator: anchor,
      expectedFence: initial,
      reason: "reconcile",
      now: () => NOW,
      onFailure: (error, context) => console.error(error, context),
      ...rest,
    },
  );
  if (!opened.ok) throw new HubFixtureError(opened.code);
  return opened.value;
}

/** A second revision of the grant that the test's Hub decided first. */
export const second = { ...grant, revision: 2 };

async function dieAt(kill: Kill, url: string, anchorPath: string) {
  using anchor = openLocalRecoveryAnchor(anchorPath, {
    instanceId: initial.instanceId,
  });
  let isArmed = false;
  const die = () => process.kill(process.pid, "SIGKILL");
  const log: HostedRecoveryLog = {
    ...anchor,
    async append(entry) {
      if (isArmed && kill === "before-append") die();
      const added = await anchor.append(entry);
      if (isArmed && kill === "after-append") die();
      return added;
    },
  };
  // The session posts each statement to its worker.
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (
    this: MessagePort,
    message: { readonly text?: string },
  ) {
    const isCommit = isArmed && message.text === "COMMIT";
    if (isCommit && kill === "before-commit") die();
    post.call(this, message);
    if (!isCommit) return;
    if (kill === "after-commit")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    die();
  };
  const hub = await openHub(url, { ...anchor, ...log });
  if (!(await hub.recordDirectoryGrant(grant)).ok)
    throw new HubFixtureError("refused");
  isArmed = true;
  await hub.recordDirectoryGrant(second);
  throw new HubFixtureError("the decision ended");
}

if (import.meta.main) {
  const [kill, url, anchorPath] = process.argv.slice(2);
  await dieAt(kill as Kill, url ?? "", anchorPath ?? "");
}
