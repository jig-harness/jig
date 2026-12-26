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

/** An Apalache that starts, and answers with the version it was asked for. */
const RUNS = (version = "") =>
  `#!/bin/sh\n[ "$1" = version ] && echo ${version}\n`;

/**
 * An empty home, and a `bunx` that notes each call and, given `apalache`,
 * leaves that program where Quint would. It ends with `exit`.
 */
function home(
  apalache?: (version?: string) => string,
  exit = apalache ? 0 : 1,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-apalache-"));
  dirs.push(dir);
  const version = loadIndex(root).index?.tools.apalache;
  const bin = join(dir, `.quint/apalache-dist-${version}/apalache/bin`);
  const calls = join(dir, "calls");
  const made = join(dir, "made");
  writeFileSync(made, apalache?.(version) ?? "");
  chmodSync(made, 0o755);
  mkdirSync(join(dir, "path"));
  writeFileSync(
    join(dir, "path", "bunx"),
    `#!/bin/sh\necho "$*" >> '${calls}'\necho 'quint said so'\n${
      apalache
        ? `/bin/mkdir -p '${bin}' && /bin/cp '${made}' '${bin}/apalache-mc' || exit\n`
        : ""
    }exit ${exit}\n`,
  );
  chmodSync(join(dir, "path", "bunx"), 0o755);
  return {
    bin,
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
    const at = home(RUNS);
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
    const at = home();
    const result = at.run();
    expectSpawnExit(result, 1);
    expect(result.stderr.toString()).toContain("quint said so");
  },
);

// The version command below starts no solver, so it cannot tell on its own
// that the first check failed.
test.skipIf(process.platform === "win32")(
  "fails each time the check that installs Apalache fails, though that check leaves Apalache there",
  () => {
    const at = home(RUNS, 1);
    for (const calls of [1, 2]) {
      const result = at.run();
      expectSpawnExit(result, 1);
      expect(at.calls()).toHaveLength(calls);
      expect(at.installed()).toBe(false);
      expect(result.stderr.toString()).toContain(
        "the check that installs it ended with exit 1: quint said so",
      );
    }
  },
);

test.skipIf(process.platform === "win32")(
  "fails when the check that installs Apalache passes and leaves none",
  () => {
    const at = home(undefined, 0);
    const result = at.run();
    expectSpawnExit(result, 1);
    expect(result.stderr.toString()).toContain("left no Apalache behind");
  },
);

// A run that was ended during the install, or a cache saved after one, leaves
// something at the path that Quint takes for Apalache.
test.skipIf(process.platform === "win32").each([
  ["a folder", (path: string) => mkdirSync(path)],
  ["an empty file", (path: string) => writeFileSync(path, "")],
  [
    "a program that ends well and says nothing",
    (path: string) => writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 }),
  ],
  [
    "a program that cannot start",
    (path: string) =>
      writeFileSync(path, "#!/bin/sh\necho no such jar >&2\nexit 1\n", {
        mode: 0o755,
      }),
  ],
  [
    "another version",
    (path: string) =>
      writeFileSync(path, "#!/bin/sh\necho 0.0.1\n", { mode: 0o755 }),
  ],
])("fails when %s is at the place of Apalache", (_, leave) => {
  const at = home(RUNS);
  mkdirSync(at.bin, { recursive: true });
  leave(join(at.bin, "apalache-mc"));
  const result = at.run();
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain("is there but does not run");
  expect(at.calls()).toEqual([]);
});
