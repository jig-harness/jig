import { expect, test } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import { scheduledZone } from "./harness-env.ts";
import { run, setup } from "./integration-fixture.ts";

test("scheduled collection refuses a repository command even when the machine confirms its argv", () => {
  const f = setup();
  try {
    const [installed] = f.machine.repositories;
    if (installed === undefined)
      throw new Error("Missing fixture installation");
    const file = join(f.root, "undeclared-data");
    const program = join(f.root, "prune.ts");
    writeFileSync(file, "keep this data");
    writeFileSync(
      program,
      'import { unlinkSync } from "node:fs"; unlinkSync(process.argv[2]);',
    );
    const declaration = {
      ...f.declaration,
      kinds: ["prune-command"],
      prune_command: [
        realpathSync.native(process.execPath),
        "--no-env-file",
        program,
        file,
      ],
    };
    writeFileSync(join(f.repo, ".config/jig.yaml"), dump({ gc: declaration }));
    f.command(["git", "add", ".config/jig.yaml"]);
    f.command(["git", "commit", "-m", "Declare cache pruning"]);
    f.command(["git", "push", "origin", "main"]);
    const { tz, weekday } = scheduledZone();
    f.env.TZ = tz;
    writeFileSync(
      f.homeFile,
      dump({
        gc: {
          repositories: [{ ...installed, bounds: declaration }],
          collect_day: weekday,
          min_free_bytes: 0,
        },
      }),
    );
    const result = run(f, ["--scheduled", "--repo", f.repo, "--json"]);
    expect(readFileSync(file, "utf8")).toBe("keep this data");
    expectSpawnExit(result, 2);
    expect(result.stderr.toString()).toContain("Unknown gc.prune_command");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 60_000);
