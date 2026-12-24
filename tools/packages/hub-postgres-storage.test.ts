// The Hub's storage tests once more, on PostgreSQL. Each file runs in a process
// of its own, since the switch to the other engine holds for a whole process
// (`hub-postgres-engine.ts`).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const root = join(import.meta.dir, "../..");
const files = [
  ...new Bun.Glob("tools/design/hub-storage*.test.ts").scanSync(root),
].sort();
/** The hosted runner has four cores, and two halves of a shard at once. */
const TOGETHER = 3;

async function run(file: string) {
  const child = Bun.spawn(
    [process.execPath, "test", "--timeout", "60000", file],
    {
      cwd: root,
      env: { ...process.env, JIG_HUB_STORAGE_TEST_ENGINE: "postgres" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0, file);
}

test.skipIf(!address)(
  "every storage test passes on PostgreSQL",
  async () => {
    expect(files.length).toBeGreaterThan(30);
    const waiting = files.values();
    const failures: unknown[] = [];
    await Promise.all(
      Array.from({ length: TOGETHER }, async () => {
        for (const file of waiting)
          await run(file).catch((error) => failures.push(error));
      }),
    );
    if (failures.length) throw new AggregateError(failures, "see each file");
  },
  400_000,
);
