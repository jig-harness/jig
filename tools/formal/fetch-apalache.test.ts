import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { loadIndex } from "./hub-models/index-file.ts";

const root = resolve(import.meta.dir, "../..");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/**
 * An empty home, and a `bunx` that notes each call and, when `installs`,
 * leaves Apalache where Quint would.
 */
function home(installs: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "jig-apalache-"));
  dirs.push(dir);
  const version = loadIndex(root).index?.tools.apalache;
  const bin = join(dir, `.quint/apalache-dist-${version}/apalache/bin`);
  const calls = join(dir, "calls");
  mkdirSync(join(dir, "path"));
  writeFileSync(
    join(dir, "path", "bunx"),
    `#!/bin/sh\necho "$*" >> '${calls}'\necho 'quint said so'\n${
      installs
        ? `/bin/mkdir -p '${bin}' && : > '${bin}/apalache-mc'\n`
        : "exit 1\n"
    }`,
  );
  chmodSync(join(dir, "path", "bunx"), 0o755);
  return {
    installed: () => existsSync(join(bin, "apalache-mc")),
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8").split("\n").filter(Boolean)
        : [],
    run: () =>
      Bun.spawnSync(
        [process.execPath, join(root, "tools/formal/fetch-apalache.ts")],
        {
          env: {
            ...process.env,
            HOME: dir,
            PATH: `${join(dir, "path")}:${process.env.PATH}`,
          },
        },
      ),
    version,
  };
}

// The stand-in for Quint is a shell script.
test.skipIf(process.platform === "win32")(
  "installs the pinned Apalache once, and not when it is there",
  () => {
    const at = home(true);
    expectSpawnExit(at.run(), 0);
    expect(at.installed()).toBe(true);
    expectSpawnExit(at.run(), 0);
    expect(at.calls()).toHaveLength(1);
    expect(at.calls()[0]).toContain(`--apalache-version=${at.version}`);
  },
);

test.skipIf(process.platform === "win32")(
  "fails with what Quint printed when Apalache is not there afterwards",
  () => {
    const at = home(false);
    const result = at.run();
    expectSpawnExit(result, 1);
    expect(result.stderr.toString()).toContain("quint said so");
  },
);
