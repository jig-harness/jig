/** A stub source and Hub around one temporary poller checkpoint. */
import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  integration,
  readRequest,
  type Wire,
  writeReply,
} from "@jig/protocol/bindings/integration";
import type {
  IntakeAcceptedReply,
  TrackerObservedRequest,
} from "@jig/protocol/contract";
import type { PollOptions } from "../main.ts";

const peer = { versions: [1] };
export const target = {
  hubInstanceId: "local-hub",
  credentialId: "private-reader",
  sourceInstanceId: "tracker-1",
  factFamily: "tracker",
  scope: "scope-a",
} as const;

export const tracker = (itemId: string) => ({
  sourceInstanceId: target.sourceInstanceId,
  namespace: target.scope,
  itemId,
  sourceRevision: 1,
  observedAtMs: Date.now(),
  state: "open",
});

export function ack(
  replyTo: string,
  acceptedCount: number,
): IntakeAcceptedReply {
  return {
    kind: "intake.accepted",
    v: 1,
    id: "ack",
    replyTo,
    payload: {
      acceptedCount,
      ignoredStaleCount: 0,
      assignedEvidenceRevisions: Array.from(
        { length: acceptedCount },
        (_, index) => ({
          subjectId: `item-${index + 1}`,
          evidenceRevision: index + 1,
        }),
      ),
      recordedAtMs: Date.now(),
    },
  };
}

export function body(name: string, reply: unknown): string {
  const result = writeReply(integration, name, reply);
  if (!result.ok) throw new Error(result.reason);
  return result.body;
}

export function read(wire: Wire, name: string) {
  const result = readRequest(integration, wire, peer);
  if (!result.ok) throw new Error(result.reason);
  expect(result.name).toBe(name);
  return result.message;
}

export function refusal(
  name: string,
  replyTo: string | undefined,
  code: string,
): string {
  return body(name, {
    kind: "error",
    v: 1,
    id: "refusal",
    ...(replyTo === undefined ? {} : { replyTo }),
    payload: { code, reason: "private reason" },
  });
}

export async function fixture(use: (options: PollOptions) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "jig-integration-"));
  const checkpointPath = join(dir, "checkpoint.json");
  try {
    await use({
      target,
      checkpointPath,
      limits: {
        maxPages: 4,
        pageItems: 2,
        minReadIntervalMs: 1,
        // Real checkpoint I/O and pacing can outlast 1 s on a busy runner.
        // CI reached 1.66 s; 50 single-core contention runs with a 1.1 s
        // acknowledgement stall peaked at 1.16 s after giving I/O headroom.
        timeoutMs: 5000,
        maxSpend: 10,
      },
      source: {
        kind: "observations",
        readCost: 2,
        async readPage({ cursor }) {
          return {
            kind: "tracker.observed",
            observations: [tracker(cursor === null ? "item-1" : "item-2")],
            nextCursor: cursor === null ? "page-2" : "high-water-mark",
            done: cursor !== null,
          };
        },
      },
      async send(wire) {
        const request = read(
          wire,
          "tracker.observed",
        ) as TrackerObservedRequest;
        return body(
          request.kind,
          ack(request.id, request.payload.observations.length),
        );
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
