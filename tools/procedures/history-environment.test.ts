/** What reading two commits asks of the git it runs and of the process around it. */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { spawnSync } from "../../plugin/shared/guarded-git-spawn.ts";
import { CHANGES, comparison, GIT_ENV, scratch } from "./test-repo.ts";

const repository = "example/app";
const shared = comparison();

afterAll(() => {
  expect(
    readdirSync(tmpdir()).filter((name) => name.startsWith("jig-history-")),
  ).toEqual([]);
});

/** Open and read `shared` in another process with its own environment. */
function inAnotherProcess(
  env: Record<string, string>,
  paths?: readonly string[],
): unknown {
  const script = `
    import { openHistory } from ${JSON.stringify(join(import.meta.dir, "history.ts"))};
    const got = await openHistory(${JSON.stringify({
      gitDir: shared.repo.gitDir,
      repository,
      base: shared.base,
      head: shared.head,
    })});
    const paths = ${JSON.stringify(paths)};
    if (!got.ok) {
      console.log(JSON.stringify({ code: got.failure.code, reason: got.failure.reason }));
    } else {
      const history = got.value;
      try {
        if (paths) {
          const files = await history.readFiles("head", paths, { each: 100, together: 100 });
          console.log(JSON.stringify(files.ok && [...files.value].map(
            ([path, file]) => [path, file.ok ? "read" : file.failure.code],
          )));
        } else {
          const changes = await history.changedPaths();
          const file = await history.readFile("head", "kept.txt", 100);
          console.log(JSON.stringify({
            version: history.gitVersion, changes, kept: file.ok && new TextDecoder().decode(file.value.bytes),
          }));
        }
      } finally {
        history.close();
      }
    }
  `;
  const dir = scratch("procedures-process");
  writeFileSync(join(dir, "read.ts"), script);
  // The hostile variables are what this test is about, so they reach the child through a shell's exports.
  const exported = Object.entries(env).map(
    ([name, value]) => `${name}=${value}`,
  );
  const result = spawnSync(
    "env",
    [...exported, process.execPath, "--no-env-file", join(dir, "read.ts")],
    { cwd: dir, env: { PATH: GIT_ENV.PATH, TMPDIR: dir } },
  );
  expectSpawnExit({ ...result, exitCode: result.status }, 0);
  return JSON.parse(result.stdout);
}

describe.skipIf(
  skipsOnWindows("process-lifecycle", "stands in for git with shell scripts"),
)("the environment git runs in", () => {
  /** A `git` first on the search path that runs `script`; `$REAL` is the real one. */
  function fakeGit(script: string): { PATH: string; dir: string } {
    const dir = scratch("procedures-fake-git");
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh\nREAL='${requireUnshimmedGit()}'\n${script}\n`,
    );
    chmodSync(join(dir, "git"), 0o755);
    return { PATH: `${dir}:${GIT_ENV.PATH}`, dir };
  }

  /** A `git` that records the paths of each `ls-tree` lookup, one line each, then runs the real one. */
  function recordingLookups(): { PATH: string; lookups: () => string[][] } {
    const fake = fakeGit(
      `case " $* " in
        *" ls-tree "*)
          seen=
          for arg; do
            if [ -n "$seen" ]; then printf '%s|' "$arg"; fi
            if [ "$arg" = -- ]; then seen=1; fi
          done >> "$(dirname "$0")/lookups"
          printf '\\n' >> "$(dirname "$0")/lookups"
          ;;
      esac
      exec "$REAL" "$@"`,
    );
    return {
      PATH: fake.PATH,
      lookups: () =>
        readFileSync(join(fake.dir, "lookups"), "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("|").slice(0, -1)),
    };
  }

  it("batches lookups of missing paths and looks up each parent once", () => {
    const git = recordingLookups();
    const paths = Array.from({ length: 70 }, (_, i) => `docs/absent/${i}.txt`);
    expect(inAnotherProcess({ PATH: git.PATH }, paths)).toEqual(
      paths.map((path) => [path, "not-found"]),
    );
    expect(git.lookups()).toEqual([
      paths.slice(0, 64),
      paths.slice(64),
      ["docs"],
      ["docs/absent"],
    ]);
  });

  it("splits a lookup whose paths are long", () => {
    const git = recordingLookups();
    const paths = ["a", "b", "c"].map((name) => name.repeat(6000));
    expect(inAnotherProcess({ PATH: git.PATH }, paths)).toEqual(
      paths.map((path) => [path, "not-found"]),
    );
    expect(git.lookups()).toEqual([paths.slice(0, 2), paths.slice(2)]);
  });

  it("holds only what it names, whatever this process inherited", () => {
    const fake = fakeGit(
      `env | cut -d= -f1 | sort -u >> "$(dirname "$0")/names"\nexec "$REAL" "$@"`,
    );
    const hostile = scratch("procedures-hostile");
    writeFileSync(
      join(hostile, ".gitconfig"),
      "[diff]\n\trenames = false\n\torderFile = /nonexistent\n",
    );
    const got = inAnotherProcess({
      PATH: fake.PATH,
      HOME: hostile,
      XDG_CONFIG_HOME: hostile,
      GIT_DIR: hostile,
      GIT_WORK_TREE: hostile,
      GIT_OBJECT_DIRECTORY: hostile,
      GIT_REPLACE_REF_BASE: "refs/other/",
      GIT_GRAFT_FILE: join(hostile, "grafts"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "diff.orderFile",
      GIT_CONFIG_VALUE_0: "/nonexistent",
      GIT_EXTERNAL_DIFF: "false",
      GIT_LITERAL_PATHSPECS: "0",
      SYNTHETIC_TOKEN: "inherited",
    });
    expect(got).toMatchObject({
      changes: { ok: true, value: CHANGES },
      kept: "unchanged\n",
    });
    const names = readFileSync(join(fake.dir, "names"), "utf8");
    // A shell adds its own working directory and nesting to what it was given.
    const given = [...new Set(names.trim().split("\n"))].filter(
      (name) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name),
    );
    expect(given.sort()).toEqual([
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_ATTR_NOSYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_NO_LAZY_FETCH",
      "GIT_NO_REPLACE_OBJECTS",
      "GIT_TERMINAL_PROMPT",
      "LC_ALL",
      "PATH",
    ]);
  });

  it("needs a git that can be told to fetch nothing", () => {
    const answers = (version: string) =>
      inAnotherProcess({
        PATH: fakeGit(
          `[ "$*" = "version" ] && { echo "${version}"; exit 0; }\nfor a; do [ "$a" = version ] && { echo "${version}"; exit 0; }; done\nexec "$REAL" "$@"`,
        ).PATH,
      });
    expect(answers("git version 2.44.4")).toEqual({
      code: "unreadable",
      reason:
        "example/app: git 2.45 or newer is needed, which can be told to fetch no missing object",
    });
    expect(answers("git version 1.99.0")).toMatchObject({ code: "unreadable" });
    expect(answers("no version")).toMatchObject({ code: "unreadable" });
    expect(answers("git version 2.45.0")).toMatchObject({ version: "2.45.0" });
    expect(answers("git version 3.0.0.rc1 (Example 1)")).toMatchObject({
      version: "3.0.0.rc1",
    });
  });

  it("is refused where no temporary repository can be made", () => {
    const TMPDIR = join(scratch("procedures-no-room"), "none");
    expect(inAnotherProcess({ TMPDIR })).toEqual({
      code: "unreadable",
      reason: "example/app: no temporary repository could be made",
    });
  });

  it("is refused where there is no git at all", () => {
    expect(inAnotherProcess({ PATH: scratch("procedures-empty") })).toEqual({
      code: "unreadable",
      reason: "example/app: git could not be run",
    });
  });
});
