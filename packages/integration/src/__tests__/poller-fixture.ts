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
import type { PollClock, PollOptions } from "../main.ts";

/** A poll clock that advances only when `wait` is called, never on wall time. */
function createControlledPollClock(
  startWallMs = Temporal.Now.instant().epochMilliseconds,
): PollClock {
  let wall = startWallMs;
  let mono = 0;
  const timeouts = new Set<{
    readonly at: number;
    readonly controller: AbortController;
  }>();
  function advance(ms: number): void {
    const target = mono + Math.max(0, ms);
    for (;;) {
      const due = [...timeouts]
        .filter((entry) => entry.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      const step = Math.max(0, due.at - mono);
      wall += step;
      mono += step;
      timeouts.delete(due);
      due.controller.abort();
    }
    const rest = target - mono;
    wall += rest;
    mono += rest;
  }
  return {
    wallMs: () => wall,
    monotonicMs: () => mono,
    async wait(ms, signal) {
      if (signal.aborted) throw signal.reason ?? new Error("aborted");
      advance(ms);
      if (signal.aborted) throw signal.reason ?? new Error("aborted");
    },
    timeout(ms) {
      const entry = {
        at: mono + Math.max(0, ms),
        controller: new AbortController(),
      };
      timeouts.add(entry);
      return {
        signal: entry.controller.signal,
        clear: () => {
          timeouts.delete(entry);
        },
      };
    },
  };
}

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
  const clock = createControlledPollClock();
  try {
    await use({
      target,
      checkpointPath,
      clock,
      limits: {
        maxPages: 4,
        pageItems: 2,
        minReadIntervalMs: 1,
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
