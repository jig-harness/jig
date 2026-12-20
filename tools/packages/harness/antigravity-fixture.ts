// Scope: what the Antigravity harness tests share: the fake `agy` wrapper, its
// plan and log, the files and envelope of a good read-only review, and the
// host admission that matches the suite's order.
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../plugin/shared/guards.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { AgyFixturePlan } from "./antigravity-program.ts";

const AGY_FIXTURE = join(import.meta.dir, "antigravity-program.ts");
export const THREAD = { threadId: "t1", threadRevision: 2 };

export function writeAgyWrapper(dir: string): string {
  const program = join(dir, "agy");
  writeFileSync(
    program,
    `#!/bin/sh\nexec '${process.execPath}' --no-env-file --config=/dev/null '${AGY_FIXTURE}' '${dir}' "$@"\n`,
  );
  chmodSync(program, 0o755);
  return program;
}

export function planAgy(dir: string, plan: AgyFixturePlan): void {
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  rmSync(join(dir, "log.jsonl"), { force: true });
}

export function readAgyLog(dir: string): Record<string, unknown>[] {
  const path = join(dir, "log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      if (!isRecord(entry)) throw new Defect(`not a log entry: ${line}`);
      return entry;
    });
}

export function reviewFiles(withPatch = false): Record<string, string> {
  const artifacts = [
    {
      artifactId: "replies",
      kind: "review-reply",
      relativePath: "replies.json",
    },
    ...(withPatch
      ? [{ artifactId: "p", kind: "patch", relativePath: "p.patch" }]
      : []),
  ];
  return {
    "replies.json": JSON.stringify({
      replies: [{ ...THREAD, body: "Verified read-only finding." }],
    }),
    ...(withPatch ? { "p.patch": "diff --git a/a b/a\n" } : {}),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Bounded read-only review complete.",
      artifacts,
      threadOutcomes: [{ ...THREAD, disposition: "replied" }],
      summaryOutcomes: [],
    }),
  };
}

export const SUCCESS_STDOUT = JSON.stringify({
  conversation_id: "c-agy-1",
  status: "SUCCESS",
  response: "Bounded read-only review complete.",
  duration_seconds: 1.4,
  num_turns: 1,
  usage: {
    input_tokens: 420,
    output_tokens: 85,
    thinking_tokens: 30,
    cache_read_tokens: 120,
    total_tokens: 505,
  },
});

/** The admission a host hands over for the suite's order (session.ts). */
export function hostAdmission(
  profileDir: string,
  edit: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({
    schema: "jig-antigravity-admission/v1",
    workId: "w7",
    attempt: 3,
    repo: "acme/app",
    stage: "review.respond",
    model: "gemini-4-neon-high",
    billingRoute: "personal-seat",
    opaqueSeatHandle: "seat-sha256:aaaaaaaaaaaaaaaa",
    profileDir,
    seatGrantRevision: 4,
    grantExpiresAtMs: Temporal.Now.instant().epochMilliseconds + 600_000,
    ...edit,
  });
}
