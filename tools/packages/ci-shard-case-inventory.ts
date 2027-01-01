import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  JunitReportError,
  parseJunitReport,
} from "../../plugin/shared/junit-report.ts";

/** List Bun's registered titles without connecting to a database. */
export function registeredCaseTitles(
  root: string,
  file: string,
  mode: "without-postgres" | "with-postgres" = "without-postgres",
): string[] {
  const workingDirectory = resolve(root);
  const target = resolve(workingDirectory, file);
  if (!statSync(target, { throwIfNoEntry: false })?.isFile())
    throw new JunitReportError(`${file}: inventory input is missing`);

  const dir = mkdtempSync(join(tmpdir(), "jig-shard-inventory-"));
  const marker = `inventory control ${basename(dir)}`;
  const reportPath = join(dir, "inventory.xml");
  try {
    const env = { ...process.env };
    // Match the hosted runner, including Bun's refusal of focused tests.
    env.CI = "true";
    delete env.JIG_HUB_POSTGRES_TEST_URL;
    delete env.JIG_RECOVERY_POSTGRES_TEST_URL;
    delete env.JIG_RECOVERY_POSTGRES_STANDBY_TEST_URL;
    if (mode === "with-postgres")
      env.JIG_HUB_POSTGRES_TEST_URL = "postgres://127.0.0.1:1/jig_inventory";

    // Start outside the repository so the inventory does not run its suite
    // preloads. The file itself loads with the usual repository working directory.
    // Bun suppresses the control case if the file or an import uses .only.
    writeFileSync(
      join(dir, "inventory.test.ts"),
      `import { test } from "bun:test";
process.chdir(${JSON.stringify(workingDirectory)});
test(${JSON.stringify(marker)}, () => {});
await import(${JSON.stringify(pathToFileURL(target).href)});
`,
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "./inventory.test.ts",
        "--test-name-pattern",
        "(?!)",
        "--pass-with-no-tests",
        "--reporter=junit",
        "--reporter-junit-suites=nested",
        `--reporter-outfile=${reportPath}`,
      ],
      {
        cwd: dir,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3_000,
        killSignal: "SIGKILL",
      },
    );
    expectSpawnExit(run, 0, "Bun registration run");

    const { cases } = parseJunitReport(readFileSync(reportPath, "utf8"));
    if (cases.some(({ skipped, failed }) => !skipped || failed))
      throw new JunitReportError(
        "JUnit report contains a case that ran or failed",
      );

    const titles = cases.map(({ name }) => name);
    if (!titles.includes(marker))
      throw new JunitReportError(
        `focused registrations hide other cases: ${titles.join(", ")}`,
      );
    const registered = titles.filter((title) => title !== marker);
    if (registered.length === 0)
      throw new JunitReportError("JUnit report has no cases");
    return registered;
  } catch (error) {
    throw new JunitReportError(
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
