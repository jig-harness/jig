// A bundle, a typecheck or a replay that reads a file outside the package
// and its declared workspace dependencies is rejected: the cache key and the
// digest do not hold that file, so a stale result would otherwise pass.
// Real builds in a scratch copy of the workspace (the checkout is never written).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { buildPackage, UndeclaredInputError } from "./build-package.ts";
import { copyWorkspace } from "./scratch-workspace.ts";

const root = join(import.meta.dirname, "..", "..");
const SLOW = 120_000;

let scratch: string;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-inputs-")));
  copyWorkspace(root, scratch);
  Bun.spawnSync(["bun", "run", "--cwd", "packages/protocol", "generate"], {
    cwd: scratch,
    stdout: "pipe",
    stderr: "pipe",
  });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const file = (path: string) => join(scratch, path);
const read = (path: string) => readFileSync(file(path), "utf8");
function write(path: string, text: string) {
  mkdirSync(dirname(file(path)), { recursive: true });
  writeFileSync(file(path), text);
}

/** Edit files, run `body`, and put every edited file back. */
async function edited(
  changes: Record<string, string | null>,
  body: () => void | Promise<void>,
) {
  const before = Object.fromEntries(
    Object.keys(changes).map((p) => {
      try {
        return [p, read(p)] as const;
      } catch {
        return [p, null] as const;
      }
    }),
  );
  for (const [p, text] of Object.entries(changes))
    if (text !== null) write(p, text);
  try {
    await body();
  } finally {
    for (const [p, text] of Object.entries(before))
      if (text === null) rmSync(file(p), { force: true });
      else write(p, text);
  }
}

const importing = (spec: string, path = "packages/app/src/main.ts") =>
  `import "${spec}";\n${read(path)}`;

describe.skipIf(
  skipsOnWindows("file-system", "the scratch workspace links packages"),
)("undeclared inputs", () => {
  test(
    "a clean build passes the input check",
    async () => {
      const built = await buildPackage(scratch, "packages/app");
      expect(built.files).toEqual(["main.js", "package.json"]);
    },
    SLOW,
  );

  test(
    "a sibling package's source that is not a declared dependency fails the build",
    async () => {
      await edited(
        {
          "packages/app/src/main.ts": importing("../../hub/src/main.ts"),
        },
        async () => {
          await expect(buildPackage(scratch, "packages/app")).rejects.toThrow(
            /outside .*packages\/app.*packages\/protocol/,
          );
          await expect(buildPackage(scratch, "packages/app")).rejects.toThrow(
            UndeclaredInputError,
          );
        },
      );
    },
    SLOW,
  );

  test(
    "a file outside packages/ fails the build",
    async () => {
      await edited(
        {
          "shared/zz.ts": "export const zz = 1;\n",
          "packages/app/src/main.ts": importing("../../../shared/zz.ts"),
        },
        async () => {
          await expect(buildPackage(scratch, "packages/app")).rejects.toThrow(
            /shared\/zz\.ts/,
          );
        },
      );
    },
    SLOW,
  );

  test(
    "the protocol left out of the manifest fails the build",
    async () => {
      const manifest = JSON.parse(read("packages/app/package.json")) as {
        dependencies?: unknown;
      };
      delete manifest.dependencies;
      await edited(
        { "packages/app/package.json": JSON.stringify(manifest) },
        async () => {
          await expect(buildPackage(scratch, "packages/app")).rejects.toThrow(
            /packages\/protocol/,
          );
        },
      );
    },
    SLOW,
  );

  test(
    "a bundle that does not build reports why, instead of throwing past the report",
    async () => {
      await edited(
        { "packages/app/src/main.ts": 'import "./no-such-file.ts";\n' },
        async () => {
          await expect(buildPackage(scratch, "packages/app")).rejects.toThrow(
            /the bundle failed: .*no-such-file/s,
          );
        },
      );
    },
    SLOW,
  );

  const task = (name: string, dir: string) =>
    Bun.spawnSync([process.execPath, "../../tools/packages/task.ts", name], {
      cwd: file(dir),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 100_000,
      killSignal: "SIGKILL",
    });

  test(
    "a typecheck that reads a file outside the package fails",
    async () => {
      await edited(
        {
          "shared/zz.ts": "export const zz = 1;\n",
          "packages/app/src/main.ts": `import { zz } from "../../../shared/zz.ts";\nconsole.log(zz);\n${read("packages/app/src/main.ts")}`,
        },
        () => {
          const run = task("typecheck", "packages/app");
          expectSpawnExit(run, 1, "typecheck");
          expect(run.stderr.toString()).toContain("shared/zz.ts");
          expect(run.stderr.toString()).toContain("the typecheck reads");
        },
      );
      expectSpawnExit(task("typecheck", "packages/app"), 0, "typecheck clean");
    },
    SLOW,
  );

  test(
    "a replay whose tests import a file outside the package fails, and the handler it reaches is recorded",
    async () => {
      const clean = task("replay", "packages/dispatcher");
      expectSpawnExit(clean, 0, "replay clean");
      const record = JSON.parse(
        read("packages/dispatcher/.evidence/replay.record"),
      ) as { reached: string[] };
      expect(record.reached).toContain(
        "packages/dispatcher/src/handlers/route-work-order.ts",
      );
      const test = "packages/dispatcher/replay/route-work-order.test.ts";
      await edited(
        {
          "shared/zz.ts": "export const zz = 1;\n",
          [test]: `import "../../../shared/zz.ts";\n${read(test)}`,
        },
        () => {
          const run = task("replay", "packages/dispatcher");
          expectSpawnExit(run, 1, "replay");
          expect(run.stderr.toString()).toContain("the replay reads");
        },
      );
    },
    SLOW,
  );
});
