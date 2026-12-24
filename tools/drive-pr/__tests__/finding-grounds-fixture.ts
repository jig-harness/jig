/** Findings, samples and a state directory shared by the finding-grounds suites. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  PrSample,
  ReviewSample,
  ThreadSample,
} from "../../../packages/harness/src/skills/drive-pr/lib/sample.ts";

const SCRIPTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/harness/src/skills/drive-pr",
);
export const REVIEW_SCRIPTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/harness/src/skills/resolve-review-comments",
);
export const SHA = "a".repeat(40);
export const AT = "2026-10-01T11:00:00.000Z";

export const ALL_FOUR = [
  "**high**",
  "",
  "**Where:** src/app.ts:42",
  "**What:** `if (token) return;`",
  "**When:** when the token is empty",
  "**So what:** the operator sees a crash",
].join("\n");
export const NONE = "This feels messy; please clean it up.";
const HIGH_HEADER = "**Correctness** | **🟠 Major** | **⚡ Quick win**";
export const LOW_HEADER = "**Style** | **🟡 Minor** | **⚡ Quick win**";
export const highBody = `${HIGH_HEADER}\n\n**Where:** src/app.ts:42\n**What:** \`if (token) return;\`\n**When:** when the token is empty\n**So what:** the operator sees a crash`;

export const threadSample = (
  over: Partial<ThreadSample> = {},
): ThreadSample => ({
  threadId: "t",
  path: "a.ts",
  line: 10,
  isResolved: true,
  startedBy: "bot-app",
  startedByBot: true,
  url: "https://example.invalid/1",
  outcome: "accepted",
  reason: "fixed it",
  settledBody: "fixed it",
  originalLine: null,
  diffSide: "RIGHT",
  isOutdated: false,
  createdAt: "2026-08-01T00:00:00Z",
  settledAt: "2026-08-01T01:00:00Z",
  commentsTruncated: false,
  category: "correctness",
  severity: "medium",
  reviewedHeadOid: null,
  body: null,
  ...over,
});
const review = (oid: string): ReviewSample => ({
  oid,
  submittedAt: `2026-08-0${oid.slice(-1)}T00:00:00Z`,
  author: "bot-app",
  isBot: true,
  initiating: true,
});
export const sample = (over: Partial<PrSample> = {}): PrSample => ({
  pr: 1,
  title: "a pr",
  state: "OPEN",
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  baseRefName: "main",
  headRefOid: "head-5",
  createdAt: "2026-08-01T00:00:00Z",
  mergedAt: null,
  mergeCommitOid: "",
  commits: [],
  reviews: [
    review("head-1"),
    review("head-2"),
    review("head-3"),
    review("head-4"),
    review("head-5"),
  ],
  threads: [],
  ...over,
});
export const REJECTED_SAMPLE = sample({
  threads: [threadSample({ severity: "high", body: NONE })],
});

export async function state(
  stateDir: string,
  args: string[],
  stdin?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(
    [process.execPath, join(SCRIPTS, "drive-state.ts"), ...args],
    {
      env: { ...process.env, DRIVE_PR_STATE_DIR: stateDir },
      stdin: stdin === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (stdin !== undefined) {
    const writer = proc.stdin as unknown as {
      write: (s: string) => void;
    };
    writer.write(stdin);
    proc.stdin?.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout: stdout.trim(), stderr, exitCode };
}

export function withStateDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "finding-grounds-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}
