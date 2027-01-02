// Scope: the install lock between processes that ask for it at the same
// moment. SQLite gives each of them a shared lock first, so without a wait each
// could stand in the other's way and both be refused.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { holdInstallLock } from "../../../packages/harness/src/switch/lock.ts";

const LOCK = join(
  import.meta.dir,
  "../../../packages/harness/src/switch/lock.ts",
);
const ROUNDS = 60;
const ROUND_MS = 50;

/** Asks for the lock at the start of each round, by the clock all of them share. */
const asker = (dir: string, startMs: number): string => `
  import { holdInstallLock } from ${JSON.stringify(LOCK)};
  const now = () => Temporal.Now.instant().epochMilliseconds;
  const got = [];
  for (let round = 0; round < ${ROUNDS}; round++) {
    const at = ${startMs} + round * ${ROUND_MS};
    while (now() < at) await Bun.sleep(at - now() > 2 ? 1 : 0);
    const held = await holdInstallLock(${JSON.stringify(dir)});
    got.push(held.ok);
    if (held.ok) held.value[Symbol.dispose]();
  }
  console.log(JSON.stringify(got));`;

test("of processes that ask at the same moment at least one gets the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-install-lock-"));
  try {
    const startMs = Temporal.Now.instant().epochMilliseconds + 500;
    const answers = await Promise.all(
      [1, 2].map(async () => {
        const child = Bun.spawn([process.execPath, "-e", asker(dir, startMs)], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr] = await Promise.all([
          child.stdout.text(),
          child.stderr.text(),
        ]);
        expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0);
        const got: unknown = JSON.parse(stdout);
        return got as boolean[];
      }),
    );
    const refusedToAll = Array.from(
      { length: ROUNDS },
      (_, round) => round,
    ).filter((round) => answers.every((got) => !got[round]));
    expect(refusedToAll).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("one that is held for long is refused soon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-install-lock-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { holdInstallLock } from ${JSON.stringify(LOCK)};
         const held = await holdInstallLock(${JSON.stringify(dir)});
         console.log(held.ok);
         for await (const _ of process.stdin);`,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("true\n");
    expect(await holdInstallLock(dir)).toMatchObject({
      ok: false,
      code: "dependency-unavailable",
    });
    child.stdin.end();
    expectSpawnExit(
      { exitCode: await child.exited, stdout: "", stderr: "" },
      0,
    );
    const held = await holdInstallLock(dir);
    expect(held.ok).toBe(true);
    if (held.ok) held.value[Symbol.dispose]();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
