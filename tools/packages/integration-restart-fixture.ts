import {
  appendFileSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import assert from "node:assert/strict";

const entry = new URL("installed/main.js", import.meta.url).href;
const { poll }: typeof import("../../packages/integration/src/main.ts") =
  await import(entry);
const result = await poll({
  target: {
    hubInstanceId: "test-hub",
    credentialId: "private-reader",
    sourceInstanceId: "tracker",
    scope: "local",
    factFamily: "tracker",
  },
  checkpointPath: "checkpoint",
  limits: {
    maxPages: 2,
    pageItems: 1,
    minReadIntervalMs: 1,
    timeoutMs: 3000,
    maxSpend: 2,
  },
  source: {
    kind: "observations",
    readCost: 1,
    async readPage({ cursor }) {
      return {
        kind: "tracker.observed",
        observations: [
          {
            sourceInstanceId: "tracker",
            namespace: "local",
            itemId: cursor ?? "first",
            sourceRevision: 1,
            observedAtMs: Temporal.Now.instant().epochMilliseconds,
            state: "open",
          },
        ],
        nextCursor: cursor === null ? "second" : "end",
        done: cursor !== null,
      };
    },
  },
  async send(wire) {
    const request: unknown = JSON.parse(wire.body);
    assert(
      request &&
        typeof request === "object" &&
        "id" in request &&
        typeof request.id === "string" &&
        /^[a-zA-Z0-9._-]+$/.test(request.id),
    );
    appendFileSync("attempts", `${wire.body}\n`);
    if (process.argv[2] === "before") process.kill(process.pid, "SIGKILL");
    const reply = JSON.stringify({
      kind: "intake.accepted",
      v: 1,
      id: "ack",
      replyTo: request.id,
      payload: {
        acceptedCount: 1,
        ignoredStaleCount: 0,
        assignedEvidenceRevisions: [
          {
            subjectId: JSON.parse(wire.body).payload.observations[0].itemId,
            evidenceRevision: 1,
          },
        ],
        recordedAtMs: Temporal.Now.instant().epochMilliseconds,
      },
    });
    const receipt = `receipt-${request.id}`;
    if (existsSync(receipt)) return readFileSync(receipt, "utf8");
    writeFileSync(receipt, reply, { flag: "wx" });
    if (process.argv[2] === "accepted") process.kill(process.pid, "SIGKILL");
    return reply;
  },
});
assert.equal(result.status, "complete");
