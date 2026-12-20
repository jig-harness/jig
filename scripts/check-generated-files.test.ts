import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";

const root = resolve(import.meta.dir, "..");
const gate = join(root, "scripts/check-generated-files.ts");

function run(cwd: string) {
  const result = Bun.spawnSync([process.execPath, gate], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

// Full gate runs check the repository inventory. Scoped runs select entries
// by their inputs. This test exercises the CLI with one real generator.
test("reports a fresh generated file and rejects stale output", () => {
  const temp = mkdtempSync(join(tmpdir(), "jig-generated-files-"));
  try {
    mkdirSync(join(temp, ".config"));
    writeFileSync(
      join(temp, ".config/change-areas.yaml"),
      [
        "areas:",
        "  fixture:",
        '    title: "Fixture"',
        '    paths: ["out.txt"]',
        "    generated:",
        '      - outputs: ["out.txt"]',
        '        source: ["source.txt", "generate.ts"]',
        "        command: bun generate.ts",
        "        check: bun generate.ts --check",
        "",
      ].join("\n"),
    );
    writeFileSync(join(temp, "source.txt"), "generated text\n");
    writeFileSync(
      join(temp, "generate.ts"),
      `const expected = await Bun.file("source.txt").text();
if (process.argv.includes("--check")) {
  if (await Bun.file("out.txt").text() !== expected) process.exitCode = 1;
} else {
  await Bun.write("out.txt", expected);
}
`,
    );
    writeFileSync(join(temp, "out.txt"), "generated text\n");
    const fresh = run(temp);
    expectSpawnExit(fresh, 0);
    expect(fresh.stdout).toContain(
      "generated-files: OK — 1 check(s) passed for 1 declared output(s) in 1 entry",
    );

    writeFileSync(join(temp, "source.txt"), "updated text\n");
    const stale = run(temp);
    expectSpawnExit(stale, 1);
    expect(stale.stderr).toContain("stale:");
    expect(stale.stderr).toContain("out.txt");
    expect(stale.stderr).toContain(
      "fix: run `bun generate.ts` and commit the result",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  // Two CLI invocations and their check processes took up to 6.21 s under load.
}, 10_000);

test("a root without the catalog, or with one declaring nothing, could not be checked", () => {
  const temp = mkdtempSync(join(tmpdir(), "jig-generated-files-"));
  try {
    expectSpawnExit(run(temp), 2);
    mkdirSync(join(temp, ".config"));
    writeFileSync(
      join(temp, ".config/change-areas.yaml"),
      'areas:\n  docs:\n    title: "Docs"\n    paths: ["**/*.md"]\n',
    );
    const result = run(temp);
    expectSpawnExit(result, 2);
    expect(result.stderr).toContain(
      "no area of the catalog declares a `generated:` entry",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a relative root reads the catalog under that root, once", () => {
  const temp = mkdtempSync(join(tmpdir(), "jig-generated-files-"));
  try {
    const consumer = join(temp, "consumer");
    mkdirSync(join(consumer, ".config"), { recursive: true });
    writeFileSync(join(consumer, "out.txt"), "x\n");
    writeFileSync(
      join(consumer, ".config/change-areas.yaml"),
      [
        "areas:",
        "  docs:",
        '    title: "Docs"',
        '    paths: ["out.txt"]',
        "    generated:",
        '      - outputs: ["out.txt"]',
        '        source: ["out.txt"]',
        "        command: echo regenerate",
        "        check: exit 0",
        "",
      ].join("\n"),
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { checkGeneratedFiles } = await import(${JSON.stringify(gate)}); process.exit(await checkGeneratedFiles("consumer"));`,
      ],
      { cwd: temp, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      },
      0,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
