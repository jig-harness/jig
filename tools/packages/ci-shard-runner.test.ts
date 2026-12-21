import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { planPackageHalves } from "./ci-shard-halves.ts";
import { PACKAGE_SHARDS } from "./ci-shards-manifest.ts";
import { requiredRetryCases } from "./hub-retry-cases.ts";

const NEW_FILE = "tools/packages/new-walkthrough.test.ts";
const NEW_CASE = "a new package case";
const runner = join(import.meta.dir, "ci-shards.ts");

function fixtureFiles(root: string) {
  for (const shard of PACKAGE_SHARDS) {
    const splitNames =
      planPackageHalves(shard.phases)[0][0]?.selection?.names ?? [];
    for (const phase of shard.phases) {
      for (const file of phase.files) {
        const required =
          phase.kind === "retry"
            ? requiredRetryCases
            : (phase.requiredCases?.[file] ?? []);
        writeCases(root, file, [
          ...new Set([...required, ...splitNames, NEW_CASE]),
        ]);
      }
    }
  }
  writeCases(root, NEW_FILE, [NEW_CASE]);
}

function writeCases(root: string, file: string, names: readonly string[]) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `
    import {expect, test} from "bun:test";
    import {appendFileSync} from "node:fs";
    if (!process.env.JIG_HUB_POSTGRES_TEST_URL) throw new Error("fixture expected PostgreSQL marker");
    for (const name of ${JSON.stringify(names)}) test(name, async () => {
      appendFileSync("cases.ndjson", JSON.stringify([${JSON.stringify(file)}, name]) + "\\n");
      if (name === process.env.PROBE_HANG)
        await new Promise(() => setInterval(() => {}, 1_000));
      expect(name).not.toBe(process.env.PROBE_FAIL);
    });
  `,
  );
}

function withFixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "jig-package-halves-test-"));
  try {
    fixtureFiles(root);
    writeFileSync(
      join(root, "package.json"),
      '{"scripts":{"test":"bun report.ts"}}',
    );
    writeFileSync(
      join(root, "report.ts"),
      String.raw`
      const args = process.argv.slice(2);
      const report = process.env.JIG_TEST_JUNIT_COPY;
      const child = Bun.spawn([process.execPath, "test", "--reporter=junit",
        "--reporter-outfile=" + report, ...args], {stdout:"inherit", stderr:"inherit"});
      const code = await child.exited;
      if (process.env.PROBE_OMIT && args.some((a) => a.startsWith("--test-name-pattern=^(?!"))) {
        const xml = await Bun.file(report).text();
        await Bun.write(report, xml.replace(/<testcase name="a new package case"[^>]*\/>/, ""));
      }
      process.exit(code);
    `,
    );
    writeFileSync(
      join(root, "run.ts"),
      `
      import { runShard } from ${JSON.stringify(runner)};
      process.exit(await runShard(process.cwd(), process.argv[2], process.env, undefined, 2));
    `,
    );
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runFixture(
  root: string,
  name: string,
  env: Record<string, string> = {},
) {
  writeFileSync(join(root, "cases.ndjson"), "");
  const done = Bun.spawnSync([process.execPath, "run.ts", name], {
    cwd: root,
    env: {
      ...process.env,
      JIG_HUB_POSTGRES_TEST_URL: "postgres://fixture",
      ...env,
    },
    timeout: 15_000,
  });
  return {
    exitCode: done.exitCode,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString(),
  };
}

test("the runtime gives program its new file without re-running other legs", () => {
  withFixture((root) => {
    const done = runFixture(root, "program");
    expectSpawnExit(done, 0);
    const files = new Set(
      readFileSync(join(root, "cases.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as [string, string])[0]),
    );
    const program = PACKAGE_SHARDS.find((shard) => shard.name === "program");
    expect(files).toEqual(
      new Set([
        NEW_FILE,
        ...(program?.phases.flatMap((phase) => phase.files) ?? []),
      ]),
    );
  });
});

test("the package runner awaits both halves and rejects failure, omission and timeout", () => {
  withFixture((root) => {
    const shard = PACKAGE_SHARDS.find(
      (candidate) => candidate.name === "first-run",
    );
    const named =
      planPackageHalves(shard?.phases ?? [])[0][0]?.selection?.names[0] ?? "";
    const passed = runFixture(root, "first-run");
    expectSpawnExit(passed, 0);
    const cases = readFileSync(join(root, "cases.ndjson"), "utf8")
      .trim()
      .split("\n");
    expect(cases.filter((line) => line.includes(NEW_CASE))).toHaveLength(1);
    expect(new Set(cases).size).toBe(cases.length);
    for (const [half, name] of [
      [1, named],
      [2, NEW_CASE],
    ] as const) {
      const failed = runFixture(root, "first-run", { PROBE_FAIL: name });
      expectSpawnExit(failed, 1);
      expect(failed.stderr).toContain(`first-run half ${half}`);
      expect(failed.stderr).toContain(`case '${name}' failed`);
      expect(readFileSync(join(root, "cases.ndjson"), "utf8")).toContain(
        half === 1 ? NEW_CASE : named,
      );
    }
    const omitted = runFixture(root, "first-run", { PROBE_OMIT: "1" });
    expectSpawnExit(omitted, 1);
    expect(omitted.stderr).toContain("different test case inventories");
    const hung = runFixture(root, "first-run", { PROBE_HANG: NEW_CASE });
    expectSpawnExit(hung, 1);
    expect(hung.stderr).toMatch(
      /first-run half 2 .*exceeded its deadline and was terminated/,
    );
  });
}, 22_000);
