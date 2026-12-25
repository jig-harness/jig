import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  binDir,
  HEAD,
  gitCleanEnv,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

/** More starts than any query needs: a loop ends here instead of filling the host. */
const MOST_STARTS = 5;

/** Runs the gh fixture with a `jq` in front that counts its starts, then starts the first `jq` on `path`. */
async function runCounted(args: readonly string[], path: string) {
  const { dir, stateDir } = writeFixture({}, scratchClean.dir);
  const tools = mkdtempSync(join(tmpdir(), "fixture-query-count-"));
  const log = join(tools, "queries");
  const jq = Bun.which("jq", { PATH: path });
  expect(jq).not.toBeNull();
  writeFakeProgram(
    join(tools, "jq"),
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.QUERY_LOG, "query\\n");
if (readFileSync(process.env.QUERY_LOG, "utf8").split("\\n").length > ${MOST_STARTS + 1}) {
  console.error("the jq stand-in was started too often");
  process.exit(97);
}
const child = Bun.spawnSync([process.env.REAL_JQ, ...process.argv.slice(2)], {
  // Without this directory: a version manager's shim searches PATH again.
  env: { ...process.env, PATH: process.env.REAL_PATH },
  stdin: "inherit", stdout: "inherit", stderr: "inherit"
});
process.exit(child.exitCode ?? 1);
`,
  );
  const child = Bun.spawn(["gh", ...args], {
    cwd: scratchClean.dir,
    env: {
      ...gitCleanEnv(),
      PATH: [tools, binDir, path].join(delimiter),
      DRIVE_PR_FIXTURES: dir,
      DRIVE_PR_STATE_DIR: stateDir,
      QUERY_LOG: log,
      REAL_JQ: jq ?? "",
      REAL_PATH: path,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const queries = readFileSync(log, "utf8").trim().split("\n").length;
  return { stdout, stderr, exitCode, queries };
}

it.each([
  {
    name: "projects and filters with one jq startup",
    args: [
      "pr",
      "view",
      "999",
      "--json",
      "state",
      "--jq",
      '[.state + "!", has("headRefOid")] | @json',
    ],
    expected: '["OPEN!",false]',
    queries: 1,
  },
  {
    name: "builds a REST liveness response with one jq startup",
    args: ["api", "repos/test/repo/pulls/999", "-i"],
    expected: `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(
      {
        state: "open",
        merged: false,
        head: { sha: HEAD },
      },
    )}`,
    queries: 1,
  },
])("the gh fixture $name", async ({ args, expected, queries }) => {
  const run = await runCounted(args, process.env.PATH ?? "");
  expectSpawnExit(run, 0);
  expect(run.stdout.trim()).toBe(expected);
  expect(run.queries).toBe(queries);
});

it("a jq that searches PATH again, as a version manager's shim does, never finds the counting jq", async () => {
  const shims = mkdtempSync(join(tmpdir(), "fixture-query-shim-"));
  // Searches the PATH it is given past its own directory, so a red run loops
  // through the counting jq, which stops at MOST_STARTS.
  writeFakeProgram(
    join(shims, "jq"),
    `#!/usr/bin/env bun
import { delimiter } from "node:path";
const PATH = process.env.PATH.split(delimiter).filter((dir) => dir !== ${JSON.stringify(shims)}).join(delimiter);
const child = Bun.spawnSync([Bun.which("jq", { PATH }), ...process.argv.slice(2)], {
  env: { ...process.env, PATH }, stdin: "inherit", stdout: "inherit", stderr: "inherit"
});
process.exit(child.exitCode ?? 1);
`,
  );
  const run = await runCounted(
    ["pr", "view", "999", "--json", "state", "--jq", ".state"],
    [shims, process.env.PATH].join(delimiter),
  );
  expect(run.queries).toBe(1);
  expectSpawnExit(run, 0);
  expect(run.stdout.trim()).toBe("OPEN");
});
