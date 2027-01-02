/**
 * `drive-local.ts`'s forge over `gh`: a deleted account's comment reads as an
 * unknown person's, and a reply it posts leaves the receipt that tells a later
 * drive it was the loop's.
 */
import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { scratch } from "./drive-local-fixtures.ts";

const SRC = new URL("../../../packages/harness/src/", import.meta.url).href;
const comment = (login: string | null, body: string) => ({
  author: login === null ? null : { login, __typename: "User" },
  body,
  createdAt: "2026-12-01T00:00:00Z",
  lastEditedAt: null,
  editor: null,
});
const THREADS = {
  pageInfo: { hasNextPage: false },
  nodes: [
    {
      id: "PRRT_a",
      isResolved: false,
      comments: {
        totalCount: 2,
        nodes: [comment("reviewer", "Rename it?"), comment(null, "I agree.")],
      },
    },
  ],
};

/** Run `code` with `forge`, over a `gh` that stores a reply as `stored`. */
async function onForge(code: string, stored: object | null = null) {
  const root = scratch("drive-local-forge-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const answers = join(root, "answers.json");
  writeFileSync(
    answers,
    JSON.stringify({
      repo: "example-org/example-repo",
      pr: {
        state: "OPEN",
        headRefOid: "head",
        baseRefOid: "base",
        headRefName: "feature",
        mergeable: "MERGEABLE",
        statusCheckRollup: [],
      },
      reply: {
        data: { addPullRequestReviewThreadReply: { comment: stored } },
      },
      api: {
        data: { repository: { pullRequest: { reviewThreads: THREADS } } },
      },
    }),
  );
  writeFakeProgram(
    join(bin, "gh"),
    `#!/usr/bin/env bun
const all = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(answers)}, "utf8"));
const args = process.argv.slice(2);
const said = all[args.some((a) => a.includes("addPullRequestReviewThreadReply")) ? "reply" : args[0]];
console.log(typeof said === "string" ? said : JSON.stringify(said));
`,
  );
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { ghForge } from "${SRC}skills/drive-pr/lib/local/gh-forge.ts";
import { agentComment } from "${SRC}shared/review-threads/agent-receipts.ts";
const forge = await ghForge();
console.log(JSON.stringify(${code}));`,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        JIG_HOME: join(root, "jig-home"),
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expectSpawnExit({ stdout, stderr, exitCode }, 0);
  return { answer: JSON.parse(stdout), stderr };
}

it("reads a thread with a deleted account's comment", async () => {
  const { answer } = await onForge("await forge.read(12)");
  expect(answer).toMatchObject({
    ok: true,
    view: { threads: [{ comments: [{ author: "reviewer" }, {}] }] },
  });
});

const REPLY = `[await forge.replyToThread("PRRT_a", "Done."), agentComment("PRRC_1", "Done.")]`;

it("leaves a receipt for the reply it posts", async () => {
  const { answer } = await onForge(REPLY, { id: "PRRC_1", body: "Done." });
  expect(answer).toEqual([{ ok: true }, { kind: "reply" }]);
});

it("says so when a posted reply left no receipt", async () => {
  const { answer, stderr } = await onForge(REPLY, { id: "PRRC_1" });
  expect(answer).toEqual([{ ok: true }, null]);
  expect(stderr).toContain("left no receipt");
});
