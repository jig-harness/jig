// Scope: one run of the installed poller against a running Hub, with the
// enrollment its host holds. The phase names where this process is killed.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";

const entry = new URL("installed/main.js", import.meta.url).href;
const {
  createHubTransport,
  poll,
}: typeof import("../../packages/integration/src/main.ts") = await import(
  entry
);
const [phase = "", enrollmentFile = "", credentialId = ""] =
  process.argv.slice(2);
const target = {
  hubInstanceId: "hub",
  credentialId,
  sourceInstanceId: "tracker",
  scope: "team",
  factFamily: "tracker",
} as const;
const send = createHubTransport({ enrollmentFile, target });
const result = await poll({
  target,
  checkpointPath: "checkpoint",
  limits: {
    maxPages: 2,
    pageItems: 1,
    minReadIntervalMs: 1,
    timeoutMs: 10_000,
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
            namespace: "team",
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
  async send(wire, signal) {
    if (phase === "before") process.kill(process.pid, "SIGKILL");
    const reply = await send(wire, signal);
    appendFileSync("replies", `${reply}\n`);
    if (phase === "accepted") process.kill(process.pid, "SIGKILL");
    return reply;
  },
});
assert.equal(result.status, "complete");
