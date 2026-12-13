/** The steward CLI runs from the installed artifact and authenticates its launch. */
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeWorkingArtifact } from "../../../../tools/plugin/artifact.ts";
import { record } from "../../../dispatch/__tests__/line-fixtures.ts";
import { STEWARD_DIGEST_DEFAULT_MAX_BYTES } from "../../../dispatch/lib/steward-digest-view.ts";
import { spawnSync } from "../../../shared/guarded-git-spawn.ts";

test("the copied skill reads its digest, refuses a wrong token and submits once", () => {
  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-steward-copy-")),
  );
  try {
    const home = join(scratch, "home");
    const consumer = join(scratch, "consumer");
    mkdirSync(home);
    mkdirSync(consumer);
    writeFileSync(
      join(consumer, "bunfig.toml"),
      'preload = ["./preload.ts"]\n',
    );
    writeFileSync(
      join(consumer, "preload.ts"),
      'throw new Error("consumer preload executed");\n',
    );
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const root = resolve(import.meta.dirname, "../../../..");
    writeWorkingArtifact(root, join(scratch, "artifact"));
    const plugin = join(scratch, "artifact", "plugin");
    const launch = record({
      action: "steward",
      pr: null,
      token: "launch-secret",
    }).record;
    const digest = {
      version: 1,
      repo: launch.repo,
      drives: [],
      needs: [],
      queue: [],
      passes: [],
      failures: [],
      load: null,
      unreported: [
        {
          record: "run-99",
          action: "pickup",
          target: "#99",
          endedAt: "2026-10-12T00:00:00.000Z",
          exit: { code: 1, signal: null },
          result: null,
          transcript: null,
          excerpt: {
            untrusted: true,
            cut: false,
            turns: [{ role: "assistant", text: "z".repeat(45_000) }],
            toolErrors: [],
          },
          output: {
            untrusted: true,
            tail: "tail\n".repeat(400),
            truncated: false,
          },
        },
      ],
    };
    const seed = join(scratch, "seed.ts");
    writeFileSync(
      seed,
      [
        `import {writeRecord} from ${JSON.stringify(join(plugin, "dispatch/lib/launches.ts"))};`,
        `import {keepStewardRun} from ${JSON.stringify(join(plugin, "dispatch/lib/steward.ts"))};`,
        `writeRecord(${JSON.stringify(launch)});`,
        `keepStewardRun(${JSON.stringify(launch.id)}, ${JSON.stringify(digest)}, Date.now());`,
      ].join("\n"),
    );
    const run = (args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [
          "--no-env-file",
          `--config=${join(plugin, "dispatch/bunfig.toml")}`,
          ...args,
        ],
        {
          cwd: consumer,
          env,
          timeout: 30_000,
        },
      );
      return { ...result, exitCode: result.status };
    };
    expectSpawnExit(run([seed]), 0);
    const cli = join(plugin, "skills/steward/scripts/steward.ts");
    const wrong = run([cli, "read", launch.id, "wrong"]);
    expectSpawnExit(wrong, 2);
    expect(wrong.stderr).toContain("token");
    const read = run([cli, "read", launch.id, launch.token]);
    expectSpawnExit(read, 0);
    expect(read.stdout.trim()).not.toContain("\n");
    // The budget covers stdout itself, its trailing newline included.
    expect(Buffer.byteLength(read.stdout, "utf8")).toBeLessThanOrEqual(
      STEWARD_DIGEST_DEFAULT_MAX_BYTES,
    );
    expect(JSON.parse(read.stdout)).toMatchObject({
      repo: launch.repo,
      version: 1,
    });
    const inspected = run([cli, "inspect", launch.id, launch.token, "run-99"]);
    expectSpawnExit(inspected, 0);
    const inspectedJson = JSON.parse(inspected.stdout) as {
      unreported: Array<{ excerpt: { turns: Array<{ text: string }> } }>;
    };
    expect(inspectedJson.unreported[0]?.excerpt.turns[0]?.text.length).toBe(
      45_000,
    );
    // Retained core work can exceed the budget on its own; the payload says
    // so rather than claiming a bound it did not reach.
    const launch2 = {
      ...record({ action: "steward", pr: null, token: "launch-secret-2" })
        .record,
      id: "20261103T153000Z-bbbbbbbb",
    };
    writeFileSync(
      seed,
      [
        `import {writeRecord} from ${JSON.stringify(join(plugin, "dispatch/lib/launches.ts"))};`,
        `import {keepStewardRun} from ${JSON.stringify(join(plugin, "dispatch/lib/steward.ts"))};`,
        `writeRecord(${JSON.stringify(launch2)});`,
        `keepStewardRun(${JSON.stringify(launch2.id)}, ${JSON.stringify({
          version: 1,
          repo: launch2.repo,
          drives: [],
          needs: [],
          passes: [],
          failures: [],
          load: null,
          queue: Array.from({ length: 60 }, (_, i) => ({
            identifier: `ISSUE-${i}`,
            title: "queued work",
            priority: 2,
            type: "task",
            size: null,
            assignee: null,
            createdAt: "2026-10-12T00:00:00.000Z",
            labels: [],
          })),
          backlog: [
            {
              kind: "cause",
              target: "#7",
              facts: "retained evidence ".repeat(2000),
            },
          ],
        })}, Date.now());`,
      ].join("\n"),
    );
    expectSpawnExit(run([seed]), 0);
    const over = run([cli, "read", launch2.id, launch2.token]);
    expectSpawnExit(over, 0);
    const overJson = JSON.parse(over.stdout) as {
      backlog: unknown[];
      queue: unknown[];
      queueOmitted: number;
      _digest: { bounded: boolean; inspect: string };
    };
    expect(overJson.queue).toHaveLength(1);
    expect(overJson.queueOmitted).toBeGreaterThan(0);
    expect(overJson.backlog).toHaveLength(1);
    expect(overJson._digest.bounded).toBe(false);

    const missing = run([cli, "inspect", launch.id, launch.token, "missing"]);
    expectSpawnExit(missing, 2);
    const proposals = join(consumer, "records.json");
    writeFileSync(proposals, "[]");
    expectSpawnExit(
      run([cli, "submit", launch.id, launch.token, "--input", proposals]),
      0,
    );
    writeFileSync(
      proposals,
      '[{"kind":"send","text":"continue","reason":"test"}]',
    );
    expectSpawnExit(
      run([cli, "submit", launch.id, launch.token, "--input", proposals]),
      2,
    );
    writeFileSync(proposals, " ".repeat(500_001));
    const oversized = run([
      cli,
      "submit",
      launch.id,
      launch.token,
      "--input",
      proposals,
    ]);
    expectSpawnExit(oversized, 2);
    expect(oversized.stderr).toContain("too large");
    expectSpawnExit(
      run([cli, "submit", launch.id, launch.token, "--input", consumer]),
      2,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 60_000);
