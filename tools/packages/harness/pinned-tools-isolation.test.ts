// The tools a repository pins in mise configuration, inside a real managed
// agent's isolation: the host's matching installations are on its PATH,
// read-only, and a tool the host lacks refuses the launch before the agent.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitDirs } from "../../../packages/harness/src/checkout.ts";
import {
  type Isolation,
  isolate,
} from "../../../packages/harness/src/isolation.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { git } from "./git-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  type Home,
  homeEnv,
  installInto,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

describe.skipIf(skipsIsolation("isolation"))(
  "an isolated agent with mise-pinned tools",
  () => {
    let suite: Suite;
    let installed: Home;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
      const made = await installInto(suite, "pinned", suite.release, {
        tools: ["claude-code"],
      });
      expectSpawnExit(made.ran, 0, "jig install");
      installed = made;
    }, 60_000);
    afterAll(() => suite?.stop());

    /** The isolation of a real worktree, built as the harness builds it. */
    async function built(
      workspace: string,
      env: Record<string, string>,
    ): Promise<{
      readonly isolation: Isolation;
      readonly env: Record<string, string>;
    }> {
      const dirs = gitDirs(workspace);
      if (!dirs.ok) throw new Error(dirs.reason);
      const outputDir = join(suite.scratch, "out", crypto.randomUUID());
      mkdirSync(outputDir, { recursive: true });
      const snapshot = join(suite.scratch, `${crypto.randomUUID()}.json`);
      writeFileSync(snapshot, "{}");
      const record = installed.record();
      const tool = record.tools.find((one) => one.id === "claude-code");
      if (tool === undefined) throw new Error("no tool is installed");
      const from = { ...homeEnv(suite, installed.home), ...env };
      const isolation = await isolate(
        {
          workspace,
          outputDir,
          tool,
          targets: { threads: [], findings: [] },
          snapshot: {} as never,
        },
        snapshot,
        {
          ...dirs.value,
          commit: git(workspace, ["rev-parse", "HEAD"]),
          ref: git(workspace, ["symbolic-ref", "HEAD"]),
        },
        record,
        from,
        join(realpathSync(suite.scratch), `jig-agent-${crypto.randomUUID()}`),
        Date.now() + 60_000,
      );
      if (!isolation.ok) throw new Error(isolation.reason);
      return { isolation: isolation.value, env: { ...isolation.value.env } };
    }

    /** A repository with one commit and a linked worktree of it. */
    function repository(name: string): string {
      const main = join(suite.scratch, "repositories", name);
      mkdirSync(main, { recursive: true });
      git(main, ["init", "-q", "-b", "main"]);
      git(main, ["config", "user.name", "Jig"]);
      git(main, ["config", "user.email", "jig@example.com"]);
      writeFileSync(join(main, "a.txt"), "one\n");
      git(main, ["add", "."]);
      git(main, ["commit", "-q", "-m", "first"]);
      const linked = join(suite.scratch, "linked", name);
      git(main, ["worktree", "add", "-q", "-b", "jig/one", linked]);
      return realpathSync(linked);
    }

    /** Commits `text` as the worktree's `.mise.toml`. */
    function pin(linked: string, text: string): void {
      writeFileSync(join(linked, ".mise.toml"), text);
      git(linked, ["add", ".mise.toml"]);
      git(linked, ["commit", "-q", "-m", "pin"]);
    }

    const run = (
      command: { program: string; args: readonly string[] },
      env: Record<string, string>,
    ) => {
      const args = [
        "-i",
        ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
        command.program,
        ...command.args,
      ];
      return runProgram("/usr/bin/env", args, { cwd: "/", env: {} });
    };

    test("provides the repository's pinned tools read-only on PATH", async () => {
      const linked = repository("mise-tools");
      pin(linked, '[tools]\nbiome = "2.1.3"\n');
      // The worktree's own edit is not the commit's, and names nothing.
      writeFileSync(join(linked, ".mise.toml"), '[tools]\nbiome = "9.9.9"\n');
      const data = join(suite.scratch, "mise", "provided");
      const bin = join(data, "installs", "biome", "2.1.3", "bin");
      mkdirSync(bin, { recursive: true });
      const program = join(bin, "biome");
      writeFileSync(program, "#!/bin/sh\nprintf 'biome 2.1.3\\n'\n");
      chmodSync(program, 0o755);
      const { isolation, env } = await built(linked, { MISE_DATA_DIR: data });
      try {
        const ran = await run(
          isolation.enter("/bin/sh", [
            "-c",
            `biome --version; touch ${JSON.stringify(join(bin, "probe"))} 2>err || true; cat err`,
          ]),
          env,
        );
        expectSpawnExit(ran, 0, "the pinned tool in the isolation");
        expect(ran.stdout).toStartWith("biome 2.1.3\n");
        expect(ran.stdout).toContain("Read-only file system");
      } finally {
        isolation.end();
      }
    });

    test("refuses a pinned tool this host lacks, naming it before the agent starts", async () => {
      const linked = repository("mise-missing");
      pin(linked, '[tools]\nbiome = "9.9.9"\n');
      const data = join(suite.scratch, "mise", "empty");
      mkdirSync(data, { recursive: true });
      await expect(built(linked, { MISE_DATA_DIR: data })).rejects.toThrow(
        /biome 9\.9\.9 \(\.mise\.toml\), which is not installed on this host under mise/,
      );
    });
  },
);
