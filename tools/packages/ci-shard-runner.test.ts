import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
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
const FIXTURE_UNIT =
  "jig-host-test-00000000-0000-0000-0000-000000000001.service";
const runner = join(import.meta.dir, "ci-shards.ts");

function fixtureFiles(root: string) {
  for (const shard of PACKAGE_SHARDS) {
    for (const phase of shard.phases) {
      for (const file of phase.files) {
        const required =
          phase.kind === "retry"
            ? requiredRetryCases
            : (phase.requiredCases?.[file] ?? []);
        writeCases(root, file, [...required, NEW_CASE]);
      }
    }
  }
  writeCases(root, NEW_FILE, [NEW_CASE]);
}

const phasesOf = (name: string) =>
  PACKAGE_SHARDS.find((shard) => shard.name === name)?.phases ?? [];

/** A case that only one half of the shard runs, and the file it is in. */
function caseOfHalf(name: string, half: 0 | 1): [file: string, name: string] {
  const [batch] = planPackageHalves(phasesOf(name))[half];
  const file = batch?.files[0] ?? "";
  const required = batch?.requiredCases?.[file]?.[0];
  if (!required) throw new Error(`${name} half ${half + 1} requires no case`);
  return [file, required];
}

function writeCases(root: string, file: string, names: readonly string[]) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `
    import {expect, test} from "bun:test";
    import {appendFileSync, writeFileSync} from "node:fs";
    if (!process.env.JIG_HUB_POSTGRES_TEST_URL) throw new Error("fixture expected PostgreSQL marker");
    for (const name of ${JSON.stringify(names)}) test(name, async () => {
      appendFileSync("cases.ndjson", JSON.stringify([${JSON.stringify(file)}, name]) + "\\n");
      if (name === process.env.PROBE_FAILED_UNIT) {
        if (process.platform === "linux") {
          appendFileSync(process.env.JIG_PACKAGE_TEST_UNITS, ${JSON.stringify(FIXTURE_UNIT)} + "\\n");
          writeFileSync("service-failed", "");
        }
      }
      if (name === process.env.PROBE_HANG) {
        if (process.platform === "linux") {
          for (const [file, detached] of [["child.pid", false], ["service.pid", true]]) {
            const child = Bun.spawn([process.execPath, "./idle.ts"], {
              detached, stdin: "ignore", stdout: "ignore", stderr: "ignore",
            });
            child.unref();
            appendFileSync(file, String(child.pid));
          }
          appendFileSync(process.env.JIG_PACKAGE_TEST_UNITS, ${JSON.stringify(FIXTURE_UNIT)} + "\\n");
        }
        await new Promise(() => setInterval(() => {}, 1_000));
      }
      expect(name).not.toBe(process.env.PROBE_FAIL);
    });
  `,
  );
}

function fixturePid(root: string, file: string): number | undefined {
  const path = join(root, file);
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, "utf8"));
  try {
    return readlinkSync(`/proc/${pid}/cwd`) === root ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function checkStopped(root: string, file: string) {
  expect(existsSync(join(root, file))).toBe(true);
  const deadline = performance.now() + 1_000;
  while (fixturePid(root, file) !== undefined && performance.now() < deadline)
    await Bun.sleep(20);
  expect(fixturePid(root, file)).toBeUndefined();
}

function writeServiceManager(root: string) {
  writeFileSync(join(root, "idle.ts"), "setInterval(() => {}, 1_000);");
  const command = join(root, "systemctl");
  writeFileSync(
    command,
    `#!${process.execPath}
    import { existsSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
    const unit = ${JSON.stringify(FIXTURE_UNIT)};
    if (!process.argv.includes(unit)) process.exit(2);
    if (process.argv.includes("list-units")) {
      if (existsSync("service-failed")) console.log(unit + " loaded failed failed");
      else {
        const pid = Number(readFileSync("service.pid", "utf8"));
        if (readlinkSync(\`/proc/\${pid}/cwd\`) !== process.cwd()) process.exit(3);
        console.log(unit + " loaded active running");
      }
    } else if (process.argv.includes("reset-failed")) {
      if (!existsSync("service-failed")) process.exit(4);
      unlinkSync("service-failed");
      writeFileSync("service-cleared", unit);
    } else if (process.argv.includes("stop")) {
      if (!existsSync("service-failed")) process.kill(Number(readFileSync("service.pid", "utf8")), "SIGKILL");
      writeFileSync("service-stopped", unit);
    } else process.exit(4);
  `,
  );
  chmodSync(command, 0o755);
}

async function withFixture(run: (root: string) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "jig-package-halves-test-"));
  try {
    fixtureFiles(root);
    if (process.platform === "linux") writeServiceManager(root);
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
      if (process.env.PROBE_OMIT) {
        const xml = await Bun.file(report).text();
        const kept = xml.split("\n").filter((line) => !line.includes('name="' + process.env.PROBE_OMIT + '"'));
        await Bun.write(report, kept.join("\n"));
      }
      process.exit(code);
    `,
    );
    writeFileSync(
      join(root, "run.ts"),
      `
      import { runShard } from ${JSON.stringify(runner)};
      process.exit(await runShard(process.cwd(), process.argv[2], process.env, undefined, 3));
    `,
    );
    await run(root);
  } finally {
    for (const file of ["child.pid", "service.pid"]) {
      const pid = fixturePid(root, file);
      if (pid !== undefined) process.kill(pid, "SIGKILL");
    }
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
      ...(process.platform === "linux"
        ? { PATH: `${root}:${process.env.PATH ?? ""}` }
        : {}),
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

test("the runtime gives program its new file without re-running other legs", async () => {
  await withFixture((root) => {
    const done = runFixture(root, "program");
    expectSpawnExit(done, 0);
    const files = new Set(
      readFileSync(join(root, "cases.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as [string, string])[0]),
    );
    const cases = readFileSync(join(root, "cases.ndjson"), "utf8")
      .trim()
      .split("\n");
    expect(cases.filter((line) => line.includes(NEW_FILE))).toHaveLength(1);
    expect(files).toEqual(
      new Set([
        NEW_FILE,
        ...phasesOf("program").flatMap((phase) => phase.files),
      ]),
    );
  });
});

test("a file that cannot be read stops only the shard that would run it", async () => {
  await withFixture((root) => {
    writeFileSync(join(root, NEW_FILE), "const broken = ;");
    for (const name of ["first-run", "hub-postgres"])
      expectSpawnExit(runFixture(root, name), 0);
    const program = runFixture(root, "program");
    expectSpawnExit(program, 1);
    expect(program.stderr).toContain(NEW_FILE);
    writeCases(root, NEW_FILE, [NEW_CASE]);
    // Both match a rule for unnamed files, but other shards name them.
    for (const file of ["first-run.test.ts", "hub-postgres-store.test.ts"])
      writeFileSync(join(root, "tools/packages", file), "const broken = ;");
    for (const name of ["program", "hub-postgres"])
      expectSpawnExit(runFixture(root, name), 0);
  });
}, 30_000);

test("a failed fixture run asks no container for its log", async () => {
  await withFixture((root) => {
    const docker = join(root, "docker");
    writeFileSync(docker, "#!/bin/sh\ntouch docker-called\n");
    chmodSync(docker, 0o755);
    const failed = runFixture(root, "first-run", {
      GITHUB_ACTIONS: "true",
      PATH: `${root}:${process.env.PATH ?? ""}`,
      PROBE_FAIL: NEW_CASE,
    });
    expectSpawnExit(failed, 1);
    expect(existsSync(join(root, "docker-called"))).toBe(false);
  });
}, 15_000);

test("the package runner clears a failed unit its suite left behind", async () => {
  await withFixture((root) => {
    const [, named] = caseOfHalf("first-run", 0);
    const failed = runFixture(root, "first-run", {
      PROBE_FAIL: named,
      PROBE_FAILED_UNIT: named,
    });
    expectSpawnExit(failed, 1);
    if (process.platform === "linux")
      expect(readFileSync(join(root, "service-cleared"), "utf8")).toBe(
        FIXTURE_UNIT,
      );
  });
}, 15_000);

test("the package runner awaits both halves and rejects failure, omission and timeout", async () => {
  await withFixture(async (root) => {
    const halves = [
      caseOfHalf("first-run", 0),
      caseOfHalf("first-run", 1),
    ] as const;
    const ran = () =>
      readFileSync(join(root, "cases.ndjson"), "utf8").trim().split("\n");
    const passed = runFixture(root, "first-run");
    expectSpawnExit(passed, 0);
    const cases = ran();
    for (const { files } of phasesOf("first-run"))
      for (const file of files)
        expect(cases).toContain(JSON.stringify([file, NEW_CASE]));
    expect(new Set(cases).size).toBe(cases.length);
    for (const [index, [, name]] of halves.entries()) {
      const failed = runFixture(root, "first-run", { PROBE_FAIL: name });
      expectSpawnExit(failed, 1);
      expect(failed.stderr).toContain(`first-run half ${index + 1}`);
      expect(failed.stderr).toContain(`case '${name}' failed`);
      expect(ran()).toEqual(expect.arrayContaining(cases));
    }
    const [omittedFile, omittedCase] = halves[1];
    const omitted = runFixture(root, "first-run", { PROBE_OMIT: omittedCase });
    expectSpawnExit(omitted, 1);
    expect(omitted.stderr).toContain(
      `${omittedFile}: required walkthrough case did not pass: ${omittedCase}`,
    );
    const hung = runFixture(root, "first-run", { PROBE_HANG: halves[1][1] });
    expectSpawnExit(hung, 1);
    expect(hung.stderr).toMatch(
      /first-run half 2 .*exceeded its deadline and was terminated/,
    );
    if (process.platform === "linux") {
      await checkStopped(root, "child.pid");
      await checkStopped(root, "service.pid");
      expect(readFileSync(join(root, "service-stopped"), "utf8")).toBe(
        FIXTURE_UNIT,
      );
    }
  });
}, 22_000);

test("the hub-storage shard runs parts 7, 8, 9 and 10 in one half and fails exit 1 when any fails", async () => {
  const halves = planPackageHalves(phasesOf("hub-storage")).map((half) =>
    half.flatMap((batch) => batch.files),
  );
  expect([...(halves[0] ?? [])].sort((a, b) => a.localeCompare(b))).toEqual([
    "tools/packages/hub-postgres-storage-10.test.ts",
    "tools/packages/hub-postgres-storage-7.test.ts",
    "tools/packages/hub-postgres-storage-8.test.ts",
    "tools/packages/hub-postgres-storage-9.test.ts",
  ]);
  expect(
    halves[1]?.some((file) => file.includes("hub-postgres-storage-")),
  ).toBe(false);

  const repairBaseStorageHalves = planPackageHalves(
    phasesOf("repair-base"),
  ).map((half) =>
    half
      .flatMap((batch) => batch.files)
      .filter((file) => file.includes("hub-postgres-storage-"))
      .sort((a, b) => a.localeCompare(b)),
  );
  expect(repairBaseStorageHalves).toEqual([
    [
      "tools/packages/hub-postgres-storage-12.test.ts",
      "tools/packages/hub-postgres-storage-2.test.ts",
      "tools/packages/hub-postgres-storage-6.test.ts",
    ],
    [],
  ]);

  await withFixture((root) => {
    const partCases = [
      [
        "tools/packages/hub-postgres-storage-7.test.ts",
        "every storage test of part 7 passes on PostgreSQL",
      ],
      [
        "tools/packages/hub-postgres-storage-8.test.ts",
        "every storage test of part 8 passes on PostgreSQL",
      ],
      [
        "tools/packages/hub-postgres-storage-9.test.ts",
        "every storage test of part 9 passes on PostgreSQL",
      ],
      [
        "tools/packages/hub-postgres-storage-10.test.ts",
        "every storage test of part 10 passes on PostgreSQL",
      ],
    ] as const;
    const passed = runFixture(root, "hub-storage");
    expectSpawnExit(passed, 0);
    const ran = readFileSync(join(root, "cases.ndjson"), "utf8")
      .trim()
      .split("\n");
    for (const { files } of phasesOf("hub-storage"))
      for (const file of files)
        expect(ran).toContain(JSON.stringify([file, NEW_CASE]));
    for (const [file, name] of partCases)
      expect(ran).toContain(JSON.stringify([file, name]));

    for (const [, name] of partCases) {
      const failed = runFixture(root, "hub-storage", { PROBE_FAIL: name });
      expectSpawnExit(failed, 1);
      expect(failed.stderr).toContain("hub-storage half 1");
      expect(failed.stderr).toContain(`case '${name}' failed`);
    }

    for (const [shard, name] of [
      ["repair-base", "every storage test of part 2 passes on PostgreSQL"],
      ["repair-base", "every storage test of part 6 passes on PostgreSQL"],
      ["program", "every storage test of part 4 passes on PostgreSQL"],
      ["program", "every storage test of part 11 passes on PostgreSQL"],
      ["repair-base", "every storage test of part 12 passes on PostgreSQL"],
      ["after-merge", "every storage test of part 13 passes on PostgreSQL"],
    ] as const) {
      const failed = runFixture(root, shard, { PROBE_FAIL: name });
      expectSpawnExit(failed, 1);
      expect(failed.stderr).toContain(`${shard} half 1`);
      expect(failed.stderr).toContain(`case '${name}' failed`);
    }
  });
}, 20_000);
