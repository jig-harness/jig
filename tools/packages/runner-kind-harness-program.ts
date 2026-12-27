// Scope: stand-in harness for runner-kind loop tests (`antigravity`,
// `opencode`, and `claude` with a custom `baseUrl`). Records the exact sign-in
// environment variables handed to `limits` and `stdio`, and answers orders
// with a valid `pickup.proposed` or a scripted refusal.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord } from "../../plugin/shared/guards.ts";

const WATCHED_ENV = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_HOME",
  "JIG_ANTIGRAVITY_HOME",
  "JIG_OPENCODE_KEY_FILE",
  "JIG_OPENCODE_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
] as const;

const [directory = "", command, kindArg = ""] = process.argv.slice(2);
const record = (text: string) => {
  const value: unknown = JSON.parse(text);
  return isRecord(value) ? value : {};
};
const plan = record(readFileSync(`${directory}/runner-kind-plan.json`, "utf8"));
const note = (entry: object) =>
  appendFileSync(
    `${directory}/runner-kind-calls.jsonl`,
    `${JSON.stringify(entry)}\n`,
  );

function observedEnv(): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const name of WATCHED_ENV) {
    const value = process.env[name];
    if (value !== undefined) seen[name] = value;
  }
  return seen;
}

const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

function limits() {
  note({ call: "limits", kind: kindArg, env: observedEnv() });
  const byKind = isRecord(plan.limits) ? plan.limits[kindArg] : undefined;
  const answer = isRecord(byKind)
    ? byKind
    : { state: "unknown", resetsAtMs: null, reason: "stand-in" };
  console.log(
    JSON.stringify({
      schema: "jig-runner-limits/v1",
      resetsAtMs: null,
      reason: "stand-in",
      ...answer,
    }),
  );
}

function propose(
  payload: Record<string, unknown>,
  replyTo: string | undefined,
) {
  const workId = String(payload.workId ?? "");
  const attempt = Number(payload.attempt ?? 1);
  const snapshot = isRecord(payload.snapshot) ? payload.snapshot : {};
  const execution = isRecord(payload.execution) ? payload.execution : {};
  const outputDir = String(execution.outputDir ?? "output");
  const model = String(execution.model ?? "unknown");
  const dir = join(process.cwd(), outputDir);
  mkdirSync(dir, { recursive: true });
  const patchText = "diff --git a/x b/x\n";
  const prText = JSON.stringify({ title: "Add it", body: "Why.", draft: true });
  writeFileSync(join(dir, "a.patch"), patchText);
  writeFileSync(join(dir, "pr.json"), prText);
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  console.log(
    JSON.stringify({
      v: 1,
      id: crypto.randomUUID(),
      replyTo,
      kind: "pickup.proposed",
      payload: {
        workId,
        attempt,
        evidenceRevision: Number(snapshot.evidenceRevision ?? 1),
        proposedBranch: "jig/item",
        patchDigest: sha256(patchText),
        artifacts: [
          {
            artifactId: "patch",
            kind: "patch",
            relativePath: "a.patch",
            digest: sha256(patchText),
            sizeBytes: Buffer.byteLength(patchText),
          },
          {
            artifactId: "pr",
            kind: "pr-draft",
            relativePath: "pr.json",
            digest: sha256(prText),
            sizeBytes: Buffer.byteLength(prText),
          },
        ],
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          tokenBreakdown: [
            {
              provider: "stand-in",
              model,
              inputTokens: 10,
              outputTokens: 5,
              startedAtMs: nowMs,
              endedAtMs: nowMs,
            },
          ],
        },
        summary: "Stand-in proposed.",
      },
    }),
  );
}

let orderedRefusal = false;

async function handleOrder(
  payload: Record<string, unknown>,
  replyTo: string | undefined,
  say: (said: object) => void,
) {
  const execution = isRecord(payload.execution) ? payload.execution : {};
  const model = String(execution.model ?? "");
  note({
    call: "order",
    workId: payload.workId,
    attempt: payload.attempt,
    model,
    env: observedEnv(),
  });
  if (typeof plan.orderBusy === "string") {
    note({
      call: "order-waiting",
      workId: payload.workId,
      attempt: payload.attempt,
    });
    while (existsSync(join(directory, plan.orderBusy))) await Bun.sleep(20);
  }
  const refusals = isRecord(plan.refusals) ? plan.refusals : {};
  const refusal = refusals[model];
  if (!isRecord(refusal)) {
    propose(payload, replyTo);
    return;
  }
  orderedRefusal = true;
  say({
    kind: "worker.refused",
    meta: {
      serverTimeMs: Temporal.Now.instant().epochMilliseconds,
      traceId: "1".padStart(32, "0"),
      retryMs: typeof refusal.retryMs === "number" ? refusal.retryMs : null,
    },
    payload: {
      workId: payload.workId,
      attempt: payload.attempt,
      code: String(refusal.code ?? "dependency-unavailable"),
      reason: String(refusal.reason ?? "Stand-in refused"),
      resetsAtMs: refusal.resetsAtMs,
      toolUnavailable: refusal.toolUnavailable,
    },
  });
}

async function answer(frame: Record<string, unknown>) {
  const { kind, id } = frame;
  const replyTo = typeof id === "string" ? id : undefined;
  const payload = isRecord(frame.payload) ? frame.payload : {};
  const say = (said: object) =>
    console.log(
      JSON.stringify({ v: 1, id: crypto.randomUUID(), replyTo, ...said }),
    );
  if (kind === "harness.handshake") {
    if (payload.managedMode && typeof plan.installationTool === "string") {
      say({
        kind: "error",
        payload: {
          code: "version-incompatible",
          reason: "An installed coding tool is unavailable",
          details: {
            toolUnavailable: true,
            installationTool: plan.installationTool,
          },
        },
      });
      return;
    }
    say({
      kind,
      payload: {
        harnessDigest: payload.expectedPackageDigest,
        protocolVersion: 1,
        supportedWorkflows: ["pickup", "review.respond"],
        ready: true,
      },
    });
    return;
  }
  if (kind === "pickup.execute") await handleOrder(payload, replyTo, say);
}

if (command === "limits") limits();
else {
  for await (const line of createInterface({ input: process.stdin }))
    await answer(record(line));
  const endBusy = plan.endBusy;
  if (orderedRefusal && typeof endBusy === "string") {
    note({ call: "end-waiting" });
    while (existsSync(join(directory, endBusy))) await Bun.sleep(20);
    note({ call: "end-done" });
  }
}
