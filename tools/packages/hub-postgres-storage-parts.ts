// Scope: the Hub's storage tests once more, on PostgreSQL, in parts. Each
// `hub-postgres-storage-<number>.test.ts` runs one part, and there are as many
// parts as there are such files. Each storage test runs in a process of its
// own, since the switch to the other engine holds for a whole process
// (`hub-postgres-engine.ts`).
import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HubFixtureError } from "./hub-server-data.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const root = join(import.meta.dir, "../..");
const filesOf = (pattern: string) =>
  [...new Bun.Glob(pattern).scanSync(root)].sort();
const partFiles = filesOf("tools/packages/hub-postgres-storage-[0-9].test.ts");

/** The hosted runner has four cores, and two halves of a shard at once. */
const TOGETHER = 3;
/** All of them end before the test's own limit, which would leave them behind. */
const LIMIT_MS = 180_000;
const CHILDREN_MS = LIMIT_MS - 20_000;

/** The seconds of the slowest ones with two others beside them, measured on
 * 2026-12-25. A file that is not here takes less than ten. */
const SECONDS: Readonly<Record<string, number>> = {
  "measurement-charges": 60,
  "measurement-retention": 46,
  "measurement-scope": 39,
  "spend-cap": 35,
  "approval-reads": 35,
  "measurement-lineage": 32,
  outbound: 27,
  clock: 26,
  result: 22,
  admission: 21,
  "standing-waits": 20,
  "effect-outcomes": 19,
  inventory: 17,
  quarantine: 16,
  recovery: 14,
  "asked-retries": 12,
  adapter: 12,
  "source-reads": 11,
  "run-out": 11,
  "owner-duty": 10,
};
const secondsOf = (file: string) =>
  SECONDS[basename(file, ".test.ts").replace("hub-storage-", "")] ?? 6;

/** Deals the files into parts of about the same length: the slowest one first,
 * and each to the part that has the least so far. */
export function dealt(files: readonly string[], count: number): string[][] {
  const parts = Array.from({ length: count }, () => ({
    files: [] as string[],
    seconds: 0,
  }));
  for (const file of files.toSorted((a, b) => secondsOf(b) - secondsOf(a))) {
    const least = parts.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.files.push(file);
    least.seconds += secondsOf(file);
  }
  return parts.map((part) => part.files);
}

export const storageParts: readonly (readonly string[])[] = dealt(
  filesOf("tools/design/hub-storage*.test.ts"),
  partFiles.length,
);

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

/** The part of one test file, by its own path. */
export function storagePartCases(testFile: string) {
  const part = partFiles.findIndex(
    (file) => basename(file) === basename(testFile),
  );
  test.skipIf(!address)(
    `every storage test of part ${part + 1} passes on PostgreSQL`,
    async () => {
      const files = storageParts[part] ?? [];
      expect(files).not.toBeEmpty();
      const waiting = files.values();
      const failures: unknown[] = [];
      const deadline = AbortSignal.timeout(CHILDREN_MS);
      await Promise.all(
        Array.from({ length: TOGETHER }, async () => {
          for (const file of waiting)
            await run(file, deadline).catch((error) => failures.push(error));
        }),
      );
      if (failures.length) throw new HubFixtureError(failures.join("\n"));
    },
    LIMIT_MS,
  );
}
