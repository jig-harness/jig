// Scope: the installed harness as the dispatcher meets it on a Codex runner,
// without Codex: `limits` and one `stdio` session. What it answers is in
// `codex.json` beside its log, and it starts no agent.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { isRecord } from "../../plugin/shared/guards.ts";

const [directory = "", command] = process.argv.slice(2);
const record = (text: string) => {
  const value: unknown = JSON.parse(text);
  return isRecord(value) ? value : {};
};
const plan = record(readFileSync(`${directory}/codex.json`, "utf8"));
const note = (entry: object) =>
  appendFileSync(`${directory}/codex.jsonl`, `${JSON.stringify(entry)}\n`);

function limits() {
  note({ call: "limits", home: process.env.CODEX_HOME });
  if (!isRecord(plan.limits)) {
    process.exitCode = 2;
    return;
  }
  const schema = "jig-runner-limits/v1";
  console.log(JSON.stringify({ schema, reason: "Said so", ...plan.limits }));
}

function answer(frame: Record<string, unknown>) {
  const { kind, id: replyTo } = frame;
  const payload = isRecord(frame.payload) ? frame.payload : {};
  const say = (said: object) =>
    console.log(
      JSON.stringify({ v: 1, id: crypto.randomUUID(), replyTo, ...said }),
    );
  if (kind === "harness.handshake")
    say({
      kind,
      payload: {
        harnessDigest: payload.expectedPackageDigest,
        protocolVersion: 1,
        supportedWorkflows: ["pickup"],
        ready: true,
      },
    });
  if (kind === "pickup.execute") {
    const { workId, attempt, execution } = payload;
    note({ call: "order", workId, attempt, execution });
    const { code = "dependency-unavailable", retryMs = null } = isRecord(
      plan.refusal,
    )
      ? plan.refusal
      : {};
    say({
      kind: "worker.refused",
      meta: {
        serverTimeMs: Temporal.Now.instant().epochMilliseconds,
        traceId: "1".padStart(32, "0"),
        retryMs,
      },
      payload: { workId, attempt, code, reason: "The stand-in ends here" },
    });
  }
}

if (command === "limits") limits();
else
  for await (const line of createInterface({ input: process.stdin }))
    answer(record(line));
