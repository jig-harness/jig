import { expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";
import { scheduledZone } from "./harness-env.ts";
import { run, setup } from "./integration-fixture.ts";

test("the collection schedule runs a confirmed prune command and records its result", () => {
  const f = setup();
  try {
    const [installed] = f.machine.repositories;
    if (installed === undefined)
      throw new Error("Missing fixture installation");
    const marker = join(f.root, "pruned");
    const program = join(f.root, "prune.ts");
    writeFileSync(
      program,
      `
    if (process.env.JIG_GC_HEAVY_LOCK !== "held") process.exit(9);
    await Bun.write(process.argv[2], process.argv[3]);
    console.log("cache pruned");
  `,
    );
    const prune_command = [
      realpathSync.native(process.execPath),
      "--no-env-file",
      program,
      marker,
      "literal ; argument",
    ];
    const declaration = {
      ...f.declaration,
      kinds: ["prune-command"],
      prune_command,
    };
    const publish = (argv: string[]) => {
      writeFileSync(
        join(f.repo, ".config/jig.yaml"),
        dump({ gc: { ...declaration, prune_command: argv } }),
      );
      f.command(["git", "add", ".config/jig.yaml"]);
      f.command(["git", "commit", "-m", "Declare cache pruning"]);
      f.command(["git", "push", "origin", "main"]);
    };
    publish(prune_command);
    const { tz, weekday } = scheduledZone();
    f.env.TZ = tz;
    f.env.RESOURCE_LOCK_BYPASS = undefined;
    f.env.CI = undefined;
    f.env.LOCK_ROOT = join(f.root, "locks");
    const schedule = (day: number, exit = 0) => {
      writeFileSync(
        f.homeFile,
        dump({
          gc: {
            repositories: [{ ...installed, bounds: declaration }],
            collect_day: day,
            min_free_bytes: 0,
          },
        }),
      );
      const result = run(f, [
        "--scheduled",
        "--repo",
        f.repo,
        "--kind",
        "prune-command",
        "--json",
      ]);
      expectSpawnExit(result, exit);
      return JSON.parse(result.stdout.toString()) as Receipt;
    };

    expect(schedule((weekday + 1) % 7).resources[0]).toMatchObject({
      outcome: "would-collect",
    });
    expect(existsSync(marker)).toBe(false);
    const collected = schedule(weekday);
    const saved = run(f, ["receipts", collected.runId]);
    expectSpawnExit(saved, 0);
    expect(JSON.parse(saved.stdout.toString())).toEqual(collected);
    expect(collected.resources[0]).toMatchObject({
      kind: "prune-command",
      outcome: "collected",
      details: { exitCode: 0, stdout: "cache pruned\n" },
    });
    expect(readFileSync(marker, "utf8")).toBe("literal ; argument");

    writeFileSync(program, 'console.log("x".repeat(70 * 1024));');
    expect(schedule(weekday, 1).resources[0]).toMatchObject({
      outcome: "failed",
      reason: "prune command exceeded the output limit",
    });

    publish([...prune_command.slice(0, -1), "changed argument"]);
    const widened = schedule(weekday);
    expect(widened.resources[0]).toMatchObject({
      outcome: "finding",
      reason: expect.stringContaining(
        "base declaration exceeds installed bounds",
      ),
    });
    expect(readFileSync(marker, "utf8")).toBe("literal ; argument");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 60_000);
