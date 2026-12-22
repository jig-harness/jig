import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ReplayError, runArea, spawnOk } from "./hub-parity/replay-run.ts";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A fresh tree with a `scripts/test.ts` that starts a descendant holding its pipes and stalls. */
function stalledTree(): { root: string; pidFile: string } {
  const root = mkdtempSync(join(tmpdir(), "jig-replay-run-"));
  temps.push(root);
  mkdirSync(join(root, "scripts"));
  const pidFile = join(root, "descendant.pid");
  writeFileSync(
    join(root, "scripts", "test.ts"),
    `import { writeFileSync } from "node:fs";
const child = Bun.spawn(
  [process.execPath, "-e", "setInterval(() => {}, 1000)"],
  { stdio: ["ignore", "inherit", "inherit"] },
);
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.stdout.write("resource lock: took the lock\\n");
setInterval(() => {}, 1000);
`,
  );
  return { root, pidFile };
}

function cleanEnv(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const bin = dirname(process.execPath);
  return { ...env, PATH: `${bin}:${env.PATH ?? ""}` };
}

/** Wait for a descendant to be gone; fails when it outlives the deadline. */
async function expectGone(
  pid: number,
  options: { ms?: number; stat?: () => string } = {},
): Promise<void> {
  const deadline = Date.now() + (options.ms ?? 5_000);
  const stat =
    options.stat ?? (() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    try {
      if (stat().split(" ")[2] === "Z") return;
    } catch (error) {
      // ENOENT (missing stat or no procfs) and ESRCH (process exited between
      // open and read) do not prove exit on their own; the next kill probe does.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH") throw error;
    }
    if (Date.now() >= deadline)
      throw new Error(`process ${pid} is still alive`);
    await Bun.sleep(50);
  }
}

function errorWithCode(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("a bounded replay command", () => {
  test.each(["ENOENT", "ESRCH"])(
    "a stat read that fails with %s does not prove a live process is gone",
    async (code) => {
      await expect(
        expectGone(process.pid, {
          ms: 100,
          stat: () => {
            throw errorWithCode(code);
          },
        }),
      ).rejects.toThrow(`process ${process.pid} is still alive`);
    },
  );

  test("a stat read that fails for another reason is not swallowed", async () => {
    await expect(
      expectGone(process.pid, {
        ms: 100,
        stat: () => {
          throw errorWithCode("EACCES");
        },
      }),
    ).rejects.toThrow("EACCES");
  });

  test("a timed-out area run ends its whole tree and returns without waiting on its pipes", async () => {
    const { root, pidFile } = stalledTree();
    const run = await runArea(root, "area", cleanEnv(), 1_500);
    expect(run.exit).not.toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await expectGone(pid);
  });

  test("a timed-out setup command ends its whole tree", async () => {
    const root = mkdtempSync(join(tmpdir(), "jig-replay-setup-"));
    temps.push(root);
    const pidFile = join(root, "descendant.pid");
    const script = `import { writeFileSync } from "node:fs";
const child = Bun.spawn(
  [process.execPath, "-e", "setInterval(() => {}, 1000)"],
  { stdio: ["ignore", "inherit", "inherit"] },
);
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.stdout.write("waiting\\n");
setInterval(() => {}, 1000);
`;
    let failure: unknown;
    try {
      await spawnOk([process.execPath, "-e", script], root, "stall", 1);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ReplayError);
    expect((failure as ReplayError).message).toContain("timed out");
    const pid = Number(readFileSync(pidFile, "utf8"));
    await expectGone(pid);
  });
});
