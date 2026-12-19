// Bundle operated entry points; copy the companion data files they read at runtime.
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { walk } from "../lib/files.ts";
import { markDisposable } from "../plugin/shared/disposable-mark.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
if (import.meta.main)
  cli(async () => {
    const entries = ["scripts", "modules", "tools"].flatMap((root) =>
      walk(root, ["fixtures", "node_modules"])
        .filter(
          (file) =>
            file.endsWith(".ts") &&
            !file.endsWith(".test.ts") &&
            !(root === "scripts" && ["build.ts", "gates.ts"].includes(file)),
        )
        .map((file) => join(root, file))
        .filter((file) =>
          readFileSync(file, "utf8").includes("import.meta.main"),
        ),
    );
    rmSync("dist", { recursive: true, force: true });
    mkdirSync("dist", { recursive: true });
    // The bundle is rebuilt on every run: tag it so `jig gc` sets it aside.
    markDisposable("dist");
    const result = await Bun.build({
      entrypoints: entries,
      outdir: "dist",
      root: ".",
      target: "bun",
      packages: "bundle",
    });
    if (!result.success) {
      console.error(result.logs);
      return 1;
    }
    copyFileSync(
      "scripts/tracker-key-patterns.txt",
      "dist/scripts/tracker-key-patterns.txt",
    );
    // Smoke-test the bundled origin-reference gate. With an explicit pattern
    // file that has no allow patterns, a clean fixture passes. With its
    // default companion file, copied above, it reads the real patterns and
    // fills their placeholders from a fixture's neutral configuration: there
    // it reports findings, among them allow patterns that exempt nothing
    // (exit 1), and never fails to find the file (exit 2). Git is kept from
    // finding the repository above the fixtures, so the gate lists each
    // fixture as a tree of its own rather than reading this repository's
    // index: the build then reads only files, which the read audit of the
    // gate set (scripts/gates-stage-scope.ts) holds to its input model. The
    // bundle's listing through git is the same shared code the unbundled
    // gate runs, and its own tests cover it.
    const fixtures = resolve("scripts/tests/fixtures");
    const bundled = (fixture: string, args: string[] = []) =>
      Bun.spawnSync(
        [
          process.execPath,
          "dist/scripts/check-no-tracker-refs.js",
          `scripts/tests/fixtures/${fixture}`,
          ...args,
        ],
        {
          env: {
            ...withoutLeakyGitEnv(),
            GIT_CEILING_DIRECTORIES: fixtures,
          },
        },
      );
    const clean = bundled("pass", [
      "scripts/tests/fixtures/tracker-key-patterns.txt",
    ]);
    if (clean.exitCode !== 0) {
      console.error(
        `bundled check-no-tracker-refs failed a clean fixture (exit ${clean.exitCode})\n${clean.stderr.toString()}`,
      );
      return 1;
    }
    const companion = bundled("pass-tracker-placeholders");
    if (
      companion.exitCode !== 1 ||
      !companion.stderr.toString().includes("[origin-reference-allowlist]")
    ) {
      console.error(
        `bundled check-no-tracker-refs did not read its companion pattern file (exit ${companion.exitCode})\n${companion.stderr.toString()}`,
      );
      return 1;
    }
    console.log(`built ${entries.length} entry points`);
    return 0;
  });
