// Scope: how the host asks a repository's ops check: in a checkout of the base
// commit that it removes again, isolated from this host.
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  askOpsCheck,
  type OpsQuestion,
} from "../../packages/dispatcher/src/host/ops-check.ts";
import { attemptWorkspace } from "../../packages/dispatcher/src/host/workspace.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-ops-check-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "sample/widgets";
const COMPLETE = '{"complete": true, "evidence": "Run 5"}';
const OPS = `#!/bin/sh
test "$1" = "#7" && test ! -e "${scratch}/secret" && echo '${COMPLETE}'
`;

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      ...[
        "git",
        "-c",
        "user.name=Owner",
        "-c",
        "user.email=owner@example.test",
      ],
      ...args,
    ],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0, `git ${args[0]}`);
  return result.stdout.toString().trim();
}

function host(name: string, probe?: string) {
  const clone = join(scratch, name);
  mkdirSync(clone);
  git(clone, "init", "--quiet");
  writeFileSync(join(clone, "ops.sh"), OPS, { mode: 0o755 });
  if (probe) writeFileSync(join(clone, "probe.ts"), probe);
  git(clone, "add", "--all");
  git(clone, "commit", "--quiet", "-m", "Base");
  writeFileSync(join(scratch, "secret"), "a token");
  const state = join(scratch, `${name}-state`);
  const question: OpsQuestion = {
    repo: REPO,
    baseSha: git(clone, "rev-parse", "HEAD"),
    command: ["./ops.sh"],
    key: "#7",
    leaseId: "lease",
    signal: new AbortController().signal,
  };
  const attempts = join(state, "attempts");
  const attempt = join(attempts, question.leaseId);
  const config = {
    git: "git",
    repositories: { [REPO]: clone },
    registries: {},
    attempts,
  };
  /** Nothing of a question stays on this host. */
  const isClean = () =>
    !existsSync(join(attempt, "ops-check")) &&
    git(clone, "worktree", "list").split("\n").length === 1;
  return { config, question, clone, attempt, isClean };
}

test("the command runs in the base commit's files, which are gone afterwards", async () => {
  const { config, question, attempt, isClean } = host("asked");
  // What an earlier process of the same attempt left.
  mkdirSync(join(attempt, "ops-check", "workspace"), {
    recursive: true,
  });
  const seen: string[] = [];
  const ask = askOpsCheck(config, async (_root, workspace, command) => {
    seen.push(readFileSync(join(workspace, "ops.sh"), "utf8"), ...command);
    return { code: 0, said: "", stdout: `${COMPLETE}\n`, isTooLong: false };
  });
  expect(await ask(question)).toEqual({
    status: "complete",
    evidence: "Run 5",
  });
  expect(seen).toEqual([OPS, "./ops.sh", "#7"]);
  expect(isClean()).toBe(true);
});

test("the lease's normal attempt cleanup owns an interrupted check checkout", async () => {
  const { config, question, clone, attempt, isClean } =
    host("attempt-owns-check");
  const ask = askOpsCheck(config, async (_root, workspace) => {
    expect(workspace).toBe(join(attempt, "ops-check", "workspace"));
    return { code: 0, said: "", stdout: COMPLETE, isTooLong: false };
  });
  const result = await ask(question);
  expect(result).toMatchObject({ status: "complete" });
  const abandoned = attemptWorkspace(
    config.git,
    clone,
    join(attempt, "ops-check"),
    [],
  );
  mkdirSync(join(attempt, "ops-check"), { recursive: true });
  await abandoned.checkout(question.baseSha, question.signal);
  expect(isClean()).toBe(false);
  await attemptWorkspace(config.git, clone, attempt, []).remove();
  expect(isClean()).toBe(true);
});

test("a check that cannot run gives no answer, and one that is stopped is asked again", async () => {
  const { config, question, isClean } = host("failing");
  const ended = { code: 2, said: "no ledger", stdout: "", isTooLong: false };
  expect(await askOpsCheck(config, async () => ended)(question)).toMatchObject({
    status: "unchecked",
    reason: expect.stringContaining("no ledger"),
  });
  const long = { ...ended, code: null, isTooLong: true };
  expect(await askOpsCheck(config, async () => long)(question)).toMatchObject({
    reason: expect.stringContaining("64 KiB"),
  });
  const missing = { ...question, baseSha: "0".repeat(40) };
  expect(await askOpsCheck(config)(missing)).toMatchObject({
    status: "unchecked",
  });
  expect(isClean()).toBe(true);
  const stop = new AbortController();
  const stopped = askOpsCheck(config, async () => {
    stop.abort();
    return ended;
  });
  await expect(stopped({ ...question, signal: stop.signal })).rejects.toThrow(
    "stopped",
  );
});

test.skipIf(process.platform === "win32")(
  "loading the host's ops check leaves its SIGTERM shutdown handler in charge",
  async () => {
    const entry = join(
      import.meta.dir,
      "../../packages/dispatcher/src/host/ops-check.ts",
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { askOpsCheck } from ${JSON.stringify(entry)};
        const watchdog = setTimeout(() => process.exit(2), 5000);
        const shutdown = Promise.withResolvers();
        process.once("SIGTERM", shutdown.resolve);
        console.log(typeof askOpsCheck);
        await shutdown.promise;
        console.log("stopping");
        await new Promise((resolve) => setImmediate(resolve));
        console.log("stopped");
        clearTimeout(watchdog);`,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 10_000 },
    );
    const reader = child.stdout.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value).trim()).toBe("function");
      child.kill("SIGTERM");
      const lines: string[] = [];
      const decoder = new TextDecoder();
      for (
        let chunk = await reader.read();
        !chunk.done;
        chunk = await reader.read()
      )
        lines.push(decoder.decode(chunk.value, { stream: true }));
      const stdout = lines.join("") + decoder.decode();
      const [exitCode, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 0, "ops-check host");
      expect(stdout.trim().split("\n")).toEqual(["stopping", "stopped"]);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  },
);

describe.skipIf(skipsIsolation("the ops check"))("in its isolation", () => {
  test("the checkout cannot use host credentials, Git metadata or either network path", async () => {
    let requests = 0;
    const endpoint = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests += 1;
        return new Response("host");
      },
    });
    try {
      expect(await (await fetch(endpoint.url)).text()).toBe("host");
      const probe = `
import { connect } from "node:net";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
assert.equal(process.argv[2], "#7");
assert.equal(process.env.OPS_TEST_CREDENTIAL, undefined);
assert.equal(existsSync(${JSON.stringify(join(scratch, "secret"))}), false);
assert.notEqual(Bun.spawnSync(["/usr/bin/git", "rev-parse", "--git-dir"]).exitCode, 0);
const url = ${JSON.stringify(endpoint.url.href)};
const connected = await new Promise((resolve) => {
  const socket = connect(${endpoint.port}, "127.0.0.1");
  const done = (value) => { socket.destroy(); resolve(value); };
  socket.once("connect", () => done(true));
  socket.once("error", () => done(false));
  socket.setTimeout(500, () => done(false));
});
assert.equal(connected, false);
assert.ok(process.env.HTTP_PROXY);
const relayed = await fetch(url, {
  proxy: process.env.HTTP_PROXY,
  signal: AbortSignal.timeout(1_000),
}).then((response) => response.ok, () => false);
assert.equal(relayed, false);
console.log(${JSON.stringify(COMPLETE)});
`;
      const { config, question, isClean } = host("isolated", probe);
      const entry = new URL(
        "../../packages/dispatcher/src/host/ops-check.ts",
        import.meta.url,
      ).href;
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { askOpsCheck } from ${JSON.stringify(entry)};
          console.log(JSON.stringify(await askOpsCheck(${JSON.stringify(config)})({
            ...${JSON.stringify(question)},
            signal: AbortSignal.timeout(10_000),
            command: ["/run/jig/runtime", "--no-env-file", "./probe.ts"],
          })));`,
        ],
        {
          env: { ...process.env, OPS_TEST_CREDENTIAL: "fake-token" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 0);
      expect(JSON.parse(stdout)).toEqual({
        status: "complete",
        evidence: "Run 5",
      });
      expect(requests).toBe(1);
      expect(existsSync(join(scratch, "secret"))).toBe(true);
      expect(isClean()).toBe(true);
    } finally {
      await endpoint.stop(true);
    }
  }, 20_000);
});
