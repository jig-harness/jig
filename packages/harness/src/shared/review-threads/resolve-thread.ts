/**
 * Resolve a review thread by its GraphQL node id. Pins the resolveReviewThread
 * mutation shape. Prints the resulting isResolved (should be `true`).
 * Resolution lives only in GraphQL — REST can neither read nor set it.
 *
 * Usage: bun resolve-thread.ts <THREAD_NODE_ID>
 *   THREAD_NODE_ID = the `threadId` field from list-unresolved-threads.ts
 *
 * Precondition (skill invariant): only call AFTER a fix or a reply is posted —
 * never resolve a thread with no audit trail. In a drive, a severe finding
 * declined without an agreeing ruling stays open (`decline-gate.ts`, exit 7).
 */

import {
  printCliErr,
  writeCliStdout,
} from "../../../../../plugin/shared/cli.ts";
import { assertResolveAdmitted, confirmThreadAnswer } from "./decline-gate.ts";
import { ghOrExit } from "./gh.ts";
import { assertThreadPrOpen } from "./thread-liveness.ts";
import { assertResolutionReply } from "./resolution-reply.ts";

// The command entry in the skill's scripts calls this function: importing the
// module resolves nothing, since the side effect is a MUTATION.
export async function executeResolveThread(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const threadId = argv[0] ?? "";
  if (threadId === "") {
    printCliErr("usage: resolve-thread.ts <thread-node-id>");
    return 2;
  }

  await assertResolutionReply(threadId);
  const recheck = await assertResolveAdmitted("resolve-thread", threadId);
  await assertThreadPrOpen("resolve-thread", threadId);
  const resolved = await ghOrExit(
    "resolve-thread",
    [
      "api",
      "graphql",
      "-f",
      `query=
mutation($threadId:ID!){
  resolveReviewThread(input:{threadId:$threadId}){ thread{ isResolved } }
}`,
      "-f",
      `threadId=${threadId}`,
      "-q",
      ".data.resolveReviewThread.thread.isResolved",
    ],
    recheck === undefined ? {} : { beforeStart: recheck },
  );
  if (resolved.trim() === "true")
    await confirmThreadAnswer("resolve-thread", threadId);
  writeCliStdout(resolved);
  return 0;
}
