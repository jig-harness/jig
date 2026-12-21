// Scope: orders name the exact commit for a patch, check-handin and the
// harness refuse a patch that does not apply while the agent can still fix it,
// and an order warns when the installation lacks the `workflows` right.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { orderPrompt } from "../../../packages/harness/src/prompt.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import { correctionProblem } from "../../../packages/harness/src/refused-handin.ts";
import { git } from "./git-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentLog,
  Dispatcher,
  handshake,
  message,
  newAttempt,
  planAgent,
  USAGE_LINE,
} from "./session.ts";
import { installInto, startSuite, type Suite } from "./suite.ts";
import { HARNESS } from "../../../packages/harness/src/isolation-check.ts";

const HARNESS_MAIN = join(
  import.meta.dir,
  "../../../packages/harness/src/main.ts",
);
const deadlineAtMs = Date.UTC(2026, 0, 2, 3, 4, 5);
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function promptFor(
  kind: "pickup.execute" | "review.respond" | "ci.repair" | "conflict.resolve",
  places: Record<string, unknown> = {},
): string {
  const payload =
    kind === "pickup.execute"
      ? {
          itemId: "12",
          baseSha: BASE_SHA,
          execution: { procedure: "do-item", deadlineAtMs },
        }
      : {
          prNumber: 7,
          headSha: HEAD_SHA,
          ...(kind === "conflict.resolve" ? { baseSha: BASE_SHA } : {}),
          execution: { procedure: "resolve-review-comments", deadlineAtMs },
        };
  return orderPrompt({ kind, payload } as unknown as Order, {
    snapshot: "/s.json",
    outputDir: "/out",
    pluginRoot: "/plugin",
    ...places,
  });
}

describe("order text names the patch commit and workflow right", () => {
  test.each(["review.respond", "ci.repair", "conflict.resolve"] as const)(
    "%s holds the exact git diff command with the PR head hash",
    (kind) => {
      const prompt = promptFor(kind, { isIsolated: true });
      expect(prompt).toContain(`git diff --cached --binary ${HEAD_SHA} --`);
      expect(prompt).toContain("the pull request's head");
      expect(prompt).not.toContain("git diff --cached --binary <base> --");
      expect(prompt).toContain(`check-handin ${kind} '/out' ${HEAD_SHA}`);
    },
  );

  test("pickup.execute holds the exact git diff command with baseSha", () => {
    const prompt = promptFor("pickup.execute", { isIsolated: true });
    expect(prompt).toContain(`git diff --cached --binary ${BASE_SHA} --`);
    expect(prompt).toContain(`check-handin pickup.execute '/out' ${BASE_SHA}`);
  });

  test("tells the agent when the installation lacks the workflows right, and stays quiet otherwise", () => {
    const warned = promptFor("pickup.execute", { noWorkflowPush: true });
    expect(warned).toContain(".github/workflows/");
    expect(warned).toContain("workflows");
    expect(warned).toContain("outside-scope");

    const granted = promptFor("pickup.execute", { noWorkflowPush: false });
    expect(granted).not.toContain(".github/workflows/");

    // A merge has to take the base's own workflow files over.
    const merging = promptFor("conflict.resolve", { noWorkflowPush: true });
    expect(merging).toContain("take the base's version whole");

    const readOnly = promptFor("review.respond", {
      readOnly: true,
      noWorkflowPush: true,
    });
    expect(readOnly).not.toContain(".github/workflows/");
  });

  test("patchInvalid correction requires a replacement patch and cannot drop it on review.respond", () => {
    const thread = {
      threadId: "t1",
      threadRevision: 2,
      disposition: "fixed" as const,
    };
    const original = {
      envelope: { threadOutcomes: [thread], summaryOutcomes: [] },
      decisions: [
        { kind: "patch" as const, digest: digestOf("old-wrong-patch") },
      ],
      patchInvalid: true as const,
    };
    const proposal = {
      schema: "jig-worker-result/v1" as const,
      summary: "Fixed.",
      artifacts: [],
      threadOutcomes: [thread],
      summaryOutcomes: [],
    };
    const dropped = correctionProblem("review.respond", original, proposal, {
      refs: [],
      contents: [],
    });
    expect(dropped).toMatchObject({
      ok: false,
      code: "proposal-mismatch",
      reason: expect.stringContaining("patch"),
    });
    const replaced = correctionProblem("review.respond", original, proposal, {
      refs: [
        {
          artifactId: "p",
          kind: "patch",
          relativePath: "fix.patch",
          digest: digestOf("new-valid-patch"),
          sizeBytes: 15,
        },
      ],
      contents: [],
    });
    expect(replaced).toBeUndefined();
  });
});

describe("check-handin verifies patch applicability against the starting commit", () => {
  test("refuses a patch made against baseSha instead of headSha, naming headSha, and accepts one made against headSha", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-check-patch-"));
    try {
      const repo = join(root, "repo");
      const out = join(root, "out");
      mkdirSync(repo);
      mkdirSync(out);
      git(repo, ["init", "--quiet", "--initial-branch=main"]);
      git(repo, ["config", "user.name", "Test"]);
      git(repo, ["config", "user.email", "test@example.test"]);
      writeFileSync(join(repo, "app.txt"), "base\n");
      git(repo, ["add", "app.txt"]);
      git(repo, ["commit", "--quiet", "-m", "base"]);
      const base = git(repo, ["rev-parse", "HEAD"]);
      writeFileSync(join(repo, "app.txt"), "pr-change\n");
      git(repo, ["add", "app.txt"]);
      git(repo, ["commit", "--quiet", "-m", "pr"]);
      const head = git(repo, ["rev-parse", "HEAD"]);

      writeFileSync(join(repo, "app.txt"), "pr-fixed\n");
      git(repo, ["add", "app.txt"]);
      const wrongPatch = `${git(repo, ["diff", "--cached", "--binary", base, "--"])}\n`;
      const rightPatch = `${git(repo, ["diff", "--cached", "--binary", head, "--"])}\n`;

      const writeHandIn = (patch: string) => {
        writeFileSync(join(out, "fix.patch"), patch);
        writeFileSync(
          join(out, "replies.json"),
          JSON.stringify({
            replies: [{ threadId: "t1", threadRevision: 1, body: "Fixed it." }],
          }),
        );
        writeFileSync(
          join(out, "jig-result.json"),
          JSON.stringify({
            schema: "jig-worker-result/v1",
            summary: "Fixed review comment.",
            artifacts: [
              { artifactId: "p", kind: "patch", relativePath: "fix.patch" },
              {
                artifactId: "r",
                kind: "review-reply",
                relativePath: "replies.json",
              },
            ],
            threadOutcomes: [
              { threadId: "t1", threadRevision: 1, disposition: "fixed" },
            ],
            summaryOutcomes: [],
          }),
        );
      };

      const cleanEnv = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
      };
      writeHandIn(wrongPatch);
      const bad = Bun.spawnSync(
        [
          process.execPath,
          HARNESS_MAIN,
          "check-handin",
          "review.respond",
          out,
          head,
        ],
        { cwd: repo, env: cleanEnv, stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(bad, 1, "wrong-base check-handin");
      expect(bad.stderr.toString()).toContain(head);
      expect(bad.stderr.toString()).toContain(
        `git diff --cached --binary ${head} --`,
      );

      writeHandIn(rightPatch);
      const good = Bun.spawnSync(
        [
          process.execPath,
          HARNESS_MAIN,
          "check-handin",
          "review.respond",
          out,
          head,
        ],
        { cwd: repo, env: cleanEnv, stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(good, 0, "valid patch check-handin");
      expect(good.stdout.toString()).toContain("Hand-in format is valid.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(skipsIsolation("the harness runs agents inside bubblewrap"))(
  "isolated harness catches a wrong-base patch before the run ends",
  () => {
    test("corrects a review.respond patch made against baseSha on the correction pass and forwards JIG_NO_WORKFLOW_PUSH", async () => {
      const suite: Suite = await startSuite({ managed: true });
      try {
        const home = await installInto(suite, "fit");
        expectSpawnExit(home.ran, 0, "jig install");
        const attempt = newAttempt(suite, "wrong-base");
        const worktree = join(attempt.root, "worktrees", "w7-a3");
        rmSync(worktree, { recursive: true, force: true });
        rmSync(join(attempt.root, "git"), { recursive: true, force: true });
        const bare = join(attempt.root, "git");
        mkdirSync(bare, { recursive: true });
        git(bare, ["init", "--quiet", "--bare", "--initial-branch=main"]);
        git(bare, [
          "remote",
          "add",
          "origin",
          "https://forge.example/acme/app.git",
        ]);
        const seed = mkdtempSync(join(tmpdir(), "jig-seed-"));
        try {
          git(seed, ["init", "--quiet", "--initial-branch=main"]);
          git(seed, ["config", "user.name", "Test"]);
          git(seed, ["config", "user.email", "test@example.test"]);
          writeFileSync(join(seed, "app.txt"), "base\n");
          git(seed, ["add", "app.txt"]);
          git(seed, ["commit", "--quiet", "-m", "base"]);
          const base = git(seed, ["rev-parse", "HEAD"]);
          writeFileSync(join(seed, "app.txt"), "pr\n");
          git(seed, ["add", "app.txt"]);
          git(seed, ["commit", "--quiet", "-m", "pr"]);
          const head = git(seed, ["rev-parse", "HEAD"]);
          git(seed, ["push", "--quiet", bare, "HEAD:refs/heads/jig/feat-7"]);
          git(bare, ["worktree", "add", "--quiet", worktree, "jig/feat-7"]);

          writeFileSync(join(worktree, "app.txt"), "pr-fixed\n");
          git(worktree, ["add", "app.txt"]);
          const wrongPatch = `${git(worktree, ["diff", "--cached", "--binary", base, "--"])}\n`;
          const rightPatch = `${git(worktree, ["diff", "--cached", "--binary", head, "--"])}\n`;
          git(worktree, ["reset", "--quiet", "--hard", head]);

          const replies = JSON.stringify({
            replies: [{ threadId: "t1", threadRevision: 2, body: "Fixed." }],
          });
          const resultJson = JSON.stringify({
            schema: "jig-worker-result/v1",
            summary: "Fixed the thread.",
            artifacts: [
              { artifactId: "p", kind: "patch", relativePath: "fix.patch" },
              {
                artifactId: "r",
                kind: "review-reply",
                relativePath: "replies.json",
              },
            ],
            threadOutcomes: [
              { threadId: "t1", threadRevision: 2, disposition: "fixed" },
            ],
            summaryOutcomes: [],
          });

          const b64 = (text: string) => Buffer.from(text).toString("base64");
          const runCheck = (patch: string) => ({
            run: [
              "/bin/sh",
              "-c",
              `d=$(mktemp -d) && printf %s ${b64(patch)} | base64 -d > "$d/fix.patch" && printf %s ${b64(replies)} | base64 -d > "$d/replies.json" && printf %s ${b64(resultJson)} | base64 -d > "$d/jig-result.json" && ${HARNESS} check-handin review.respond "$d" ${head}`,
            ],
          });
          planAgent(suite, {
            tries: [runCheck(wrongPatch), runCheck(rightPatch)],
            files: {
              "fix.patch": wrongPatch,
              "replies.json": replies,
              "jig-result.json": resultJson,
            },
            correctedFiles: {
              "fix.patch": rightPatch,
              "replies.json": replies,
              "jig-result.json": resultJson,
            },
            stdout: USAGE_LINE,
          });

          const snapshot = attempt.deliver("evidence.json", {
            pr: {
              prNumber: 7,
              branch: "jig/feat-7",
              headSha: head,
              baseSha: base,
              mergeableState: "clean",
            },
            threads: [{ threadId: "t1", threadRevision: 2, resolved: false }],
          });
          const session = new Dispatcher(suite, home, attempt.root, {
            JIG_NO_WORKFLOW_PUSH: "1",
          });
          await session.send(handshake(home, true));
          expect((await session.next())?.kind).toBe("harness.handshake");
          await session.send(
            message(
              "review.respond",
              {
                workId: "w7",
                attempt: 3,
                authorityGeneration: 7,
                repo: "acme/app",
                prNumber: 7,
                headSha: head,
                threads: [{ threadId: "t1", threadRevision: 2 }],
                snapshot,
                execution: {
                  workspaceRef: "worktrees/w7-a3",
                  outputDir: "artifacts/w7-a3",
                  procedure: "resolve-review-comments",
                  model: "claude-sonnet-5-5",
                  effort: "high",
                  deadlineAtMs:
                    Temporal.Now.instant().epochMilliseconds + 60_000,
                },
                publicationMode: "proposal-only",
              },
              "ord-1",
            ),
          );
          const first = await session.next();
          expect(first).toMatchObject({ kind: "worker.evidence.refresh" });
          await session.send({
            ...message("worker.evidence.updated", {
              workId: "w7",
              attempt: 3,
              snapshot,
            }),
            replyTo: first?.id,
          });
          const answer = await session.next();
          const ran = await session.ended();
          expectSpawnExit(ran, 0, "corrected wrong-base patch");
          expect(answer?.kind).toBe("review.proposed");

          const starts = agentLog(suite).filter(
            ({ event }) => event === "started",
          );
          const tries = agentLog(suite).filter(
            ({ event }) => event === "tried",
          );
          expect(tries[0]?.failed).toContain(head);
          expect(tries[0]?.failed).toContain(
            `git diff --cached --binary ${head} --`,
          );
          expect(tries[1]?.found).toContain("Hand-in format is valid.");
          expect(starts).toHaveLength(2);
          expect(starts[0]?.input).toContain(
            `git diff --cached --binary ${head} --`,
          );
          expect(starts[0]?.input).toContain(
            `${HARNESS} check-handin review.respond '`,
          );
          expect(starts[0]?.input).toContain(".github/workflows/");
          expect(starts[1]?.input).toContain(head);
          expect(starts[1]?.input).toContain(
            `git diff --cached --binary ${head} --`,
          );
        } finally {
          rmSync(seed, { recursive: true, force: true });
        }
      } finally {
        suite.stop();
      }
    }, 60_000);
  },
);
