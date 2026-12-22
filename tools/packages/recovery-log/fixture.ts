import { createHash } from "node:crypto";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type FenceAdvance,
  type ReadRecoveryTail,
  type RecoveryCheckpoint,
  type RecoveryFence,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { openLocalRecoveryAnchor } from "./local-anchor.ts";

export const initialFence = {
  instanceId: "hub",
  coordinatorFenceToken: 1,
  recoveryEpoch: 0,
};

export class FixtureRequestError extends Error {
  readonly code = "recovery-fixture-request-failed";
}

export function decision(
  opId: string,
  previous: RecoveryCheckpoint = EMPTY_RECOVERY_CHECKPOINT,
) {
  const payload = new TextEncoder().encode(opId);
  return {
    ...initialFence,
    partition: "work",
    expectedPrevSeq: previous.seq,
    expectedPrevDigest: previous.digest,
    version: 1,
    opId,
    retryKey: null,
    payloadDigest: `sha256:${createHash("sha256").update(payload).digest("hex")}`,
    payload: Array.from(payload),
    decidedTransition: JSON.stringify({ opId, state: "recorded" }),
  };
}

export async function anchorRequest<T>(
  url: string,
  operation: string,
  body: unknown,
): Promise<T> {
  const response = await fetch(`${url}/${operation}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok)
    throw new FixtureRequestError(
      `Fixture ${operation} failed with status ${response.status}`,
    );
  return (await response.json()) as T;
}

function serveAnchor(path: string) {
  const anchor = openLocalRecoveryAnchor(path);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const method = new URL(request.url).pathname;
      const body = await request.json();
      switch (method) {
        case "/append": {
          const entry = body as Omit<AppendRecoveryEntry, "payload"> & {
            payload: number[];
          };
          return Response.json(
            await anchor.append({
              ...entry,
              payload: Uint8Array.from(entry.payload),
            }),
          );
        }
        case "/tail":
          return Response.json(await anchor.readTail(body as ReadRecoveryTail));
        case "/coordinator":
          return Response.json(await anchor.readCoordinator(body as string));
        case "/fence": {
          const { expected, advance } = body as {
            expected: RecoveryFence;
            advance: FenceAdvance;
          };
          return Response.json(await anchor.advanceFence(expected, advance));
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  process.send?.({ ready: server.url.origin });
}

if (import.meta.main) {
  const path = process.env.ANCHOR_PATH;
  const url = process.env.WRITER_URL;
  if (path) serveAnchor(path);
  if (url) {
    if (process.env.WRITER_PHASE === "before") {
      process.send?.({ ready: "before" });
    } else {
      process.send?.({
        ready: await anchorRequest(url, "append", decision("stop")),
      });
    }
    process.on("message", () => {
      // Keep the IPC channel open until the test kills the writer.
    });
  }
}
