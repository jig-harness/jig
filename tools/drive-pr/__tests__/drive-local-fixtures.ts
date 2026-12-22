/**
 * Fixtures for the level-1 loop and round-task tests: a real git repository
 * whose pull request conflicts with its base, a recorded forge that replays
 * scripted reads and records every write, an agent that makes real commits,
 * and a clock that only moves when the loop sleeps.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ForgeRead,
  ForgeWrite,
  Forge,
  PrView,
} from "../../../packages/harness/src/skills/drive-pr/lib/local/forge.ts";
import type { AgentRunner } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/run.ts";
import { REPLIES_DRAFT } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/review.ts";
import { renderLedger } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";

/** Fixed dates, so two repositories built the same way have the same commits. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** Run git in `cwd`; its trimmed stdout. A failure throws, failing the test. */
export function gitIn(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  if (r.exitCode !== 0)
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

export function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export interface FixtureRepo {
  dir: string;
  /** The base branch's tip, which the feature branch conflicts with. */
  base: string;
  /** The feature branch's head before any round. */
  head: string;
}

/** Set the identity that the worker's own merge subprocess uses in this fixture. */
export function configureFixtureIdentity(dir: string): void {
  gitIn(dir, "config", "user.name", GIT_ENV.GIT_COMMITTER_NAME);
  gitIn(dir, "config", "user.email", GIT_ENV.GIT_COMMITTER_EMAIL);
}

/** A repository on branch `feature`, whose change to `a.txt` conflicts with `main`'s. */
export function conflictingRepo(root: string): FixtureRepo {
  const dir = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  gitIn(dir, "init", "-q", "-b", "main");
  configureFixtureIdentity(dir);
  writeFileSync(join(dir, "a.txt"), "start\n");
  gitIn(dir, "add", "a.txt");
  gitIn(dir, "commit", "-q", "-m", "start");
  gitIn(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.txt"), "feature\n");
  gitIn(dir, "commit", "-q", "-am", "feature change");
  const head = gitIn(dir, "rev-parse", "HEAD");
  gitIn(dir, "checkout", "-q", "main");
  writeFileSync(join(dir, "a.txt"), "main\n");
  gitIn(dir, "commit", "-q", "-am", "main change");
  const base = gitIn(dir, "rev-parse", "HEAD");
  gitIn(dir, "checkout", "-q", "feature");
  return { dir, base, head };
}

/** One recorded read: the fields that differ from an open, clean, green pull request. The head is the branch's pushed head. */
export type RecordedRead = Partial<Omit<PrView, "headSha">>;

export interface RecordedForge extends Forge {
  calls: string[];
  ledgers: string[];
  /** Reads not yet replayed. */
  remaining(): number;
}

/** A forge that replays `reads` in order and records every write. */
export function recordedForge(
  repo: FixtureRepo,
  reads: RecordedRead[],
): RecordedForge {
  let remoteHead = repo.head;
  const queue = [...reads];
  const calls: string[] = [];
  const ledgers: string[] = [];
  const ok: ForgeWrite = { ok: true };
  return {
    calls,
    ledgers,
    remaining: () => queue.length,
    async read(pr): Promise<ForgeRead> {
      const next = queue.shift();
      if (next === undefined)
        return { ok: false, reason: "no recorded read left" };
      calls.push("read");
      return {
        ok: true,
        view: {
          state: "OPEN",
          repo: "example/widgets",
          number: pr,
          branch: "feature",
          baseSha: repo.base,
          mergeable: "MERGEABLE",
          failedChecks: [],
          pendingChecks: [],
          threads: [],
          ...next,
          headSha: remoteHead,
        },
      };
    },
    async ledgerGeneration() {
      return { ok: true, generation: 0 } as const;
    },
    async push(workspace, branch, expectedHeadSha) {
      if (expectedHeadSha !== remoteHead)
        return { ok: false, reason: "the branch moved" };
      remoteHead = gitIn(workspace, "rev-parse", "HEAD");
      calls.push(`push ${branch}`);
      return ok;
    },
    async replyToThread(threadId) {
      calls.push(`reply ${threadId}`);
      return ok;
    },
    async resolveThread(threadId) {
      calls.push(`resolve ${threadId}`);
      return ok;
    },
    async writeLedger(_pr, ledger) {
      // Rendered as every driver renders it, the way the kept client posts it.
      const rendered = renderLedger(ledger);
      if ("error" in rendered) return { ok: false, reason: rendered.error };
      ledgers.push(rendered.body);
      return ok;
    },
  };
}

/** An agent that does each round task's work with real commits, and records which tasks it ran. */
export function committingAgent(
  ran: string[],
  before?: () => void,
): AgentRunner {
  return async (req) => {
    before?.();
    ran.push(req.kind);
    const ws = req.workspace;
    if (req.order.kind === "conflict.resolve") {
      writeFileSync(join(ws, "a.txt"), "feature\nmain\n");
      gitIn(ws, "add", "a.txt");
      gitIn(ws, "commit", "-q", "--no-edit");
    } else if (req.order.kind === "ci.repair") {
      writeFileSync(join(ws, "fix.txt"), "fixed\n");
      gitIn(ws, "add", "fix.txt");
      gitIn(ws, "commit", "-q", "-m", "fix the failing check");
    } else {
      writeFileSync(join(ws, "review.txt"), "addressed\n");
      gitIn(ws, "add", "review.txt");
      gitIn(ws, "commit", "-q", "-m", "address review");
      mkdirSync(req.outDir, { recursive: true });
      const replies = req.order.payload.threads.map((t) => ({
        ...t,
        body: "Done in the latest commit.",
        resolve: true,
      }));
      writeFileSync(
        join(req.outDir, REPLIES_DRAFT),
        JSON.stringify({ replies }),
      );
    }
    return {
      ok: true,
      summary: `${req.kind} done`,
      checksPassed: true,
      inputTokens: 10,
      outputTokens: 5,
    };
  };
}

/** A clock that moves only when slept on. */
export function steppedClock(startMs = 1_800_000_000_000) {
  let now = startMs;
  return {
    nowMs: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

export const LOOP_OPTIONS = {
  pr: 42,
  model: "fixture-model",
  maxRounds: 10,
  roundTimeoutMs: 60_000,
  waitBudgetMs: 600_000,
  pollMs: 30_000,
};
