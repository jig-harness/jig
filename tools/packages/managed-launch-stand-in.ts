// Scope: a harness that is none. It answers the dispatcher as the installed one
// does and hands in a proposal, with no isolation and no agent.
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord } from "../../plugin/shared/guards.ts";
import { digestOf } from "../../packages/harness/src/digest.ts";

const FILES = [
  {
    artifactId: "patch",
    kind: "patch",
    relativePath: "a.patch",
    text: "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x\n",
  },
  {
    artifactId: "pr",
    kind: "pr-draft",
    relativePath: "pr.json",
    text: JSON.stringify({ title: "Add it", body: "Why.", draft: true }),
  },
];

const nowMs = Temporal.Now.instant().epochMilliseconds;
const spent = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  stage: "pickup.execute",
  inputTokens: 1,
  outputTokens: 1,
  startedAtMs: nowMs,
  endedAtMs: nowMs,
};

function say(replyTo: unknown, kind: string, payload: object) {
  const id = crypto.randomUUID();
  console.log(JSON.stringify({ kind, v: 1, id, replyTo, payload }));
}

function handIn(replyTo: unknown, order: Record<string, unknown>) {
  const { workId, attempt, snapshot, execution } = order;
  assert(isRecord(snapshot) && isRecord(execution));
  const directory = join(process.cwd(), String(execution.outputDir));
  mkdirSync(directory, { recursive: true });
  const artifacts = FILES.map(({ text, ...artifact }) => {
    writeFileSync(join(directory, artifact.relativePath), text);
    return {
      ...artifact,
      digest: digestOf(text),
      sizeBytes: Buffer.byteLength(text),
    };
  });
  say(replyTo, "pickup.proposed", {
    workId,
    attempt,
    evidenceRevision: snapshot.evidenceRevision,
    proposedBranch: "jig/item-12",
    patchDigest: artifacts[0]?.digest,
    artifacts,
    usage: { inputTokens: 1, outputTokens: 1, tokenBreakdown: [spent] },
    summary: "Added it.",
  });
}

// It knows no limits of an account.
const answers = process.argv[2] === "stdio";
if (!answers) process.exitCode = 2;
for await (const line of answers
  ? createInterface({ input: process.stdin })
  : []) {
  const frame: unknown = JSON.parse(line);
  if (!isRecord(frame) || !isRecord(frame.payload)) continue;
  const { kind, id, payload } = frame;
  if (kind === "harness.handshake")
    say(id, kind, {
      harnessDigest: payload.expectedPackageDigest,
      protocolVersion: 1,
      supportedWorkflows: ["pickup"],
      ready: true,
    });
  if (kind === "pickup.execute") handIn(id, payload);
}
