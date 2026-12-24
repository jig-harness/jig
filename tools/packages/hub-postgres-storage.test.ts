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

/** All of them end before the test's own limit, which would leave them behind. */
const LIMIT_MS = 400_000;
const CHILDREN_MS = LIMIT_MS - 20_000;

async function run(file: string, signal: AbortSignal) {
  const child = Bun.spawn(
    [process.execPath, "test", "--timeout", "60000", file],
    {
      cwd: root,
      env: { ...process.env, JIG_HUB_STORAGE_TEST_ENGINE: "postgres" },
      stdout: "pipe",
      stderr: "pipe",
      signal,
      killSignal: "SIGKILL",
    },
  );
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0, file);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

test.skipIf(!address)(
  "every storage test passes on PostgreSQL",
  async () => {
    expect(files.length).toBeGreaterThan(30);
    const waiting = files.values();
    const failures: unknown[] = [];
    const deadline = AbortSignal.timeout(CHILDREN_MS);
    await Promise.all(
      Array.from({ length: TOGETHER }, async () => {
        for (const file of waiting)
          await run(file, deadline).catch((error) => failures.push(error));
      }),
    );
    if (failures.length) throw new AggregateError(failures, "see each file");
  },
  LIMIT_MS,
);
