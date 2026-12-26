// Scope: the ownership log of package test services and the batch cleanup that
// reads it, against a stand-in for the user service manager.
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const module = join(import.meta.dir, "package-test-units.ts");
const scratch = mkdtempSync(join(tmpdir(), "jig-package-units-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;

/** Run one call of the module in a child whose PATH starts at `root`. */
function inChild(root: string, body: string, log = join(root, "units")) {
  writeFileSync(
    join(root, "call.ts"),
    `import { registerPackageTestUnit, stopPackageTestUnits } from ${JSON.stringify(module)};\n${body}`,
  );
  const done = Bun.spawnSync([process.execPath, "call.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ""}`,
      JIG_PACKAGE_TEST_UNITS: log,
    },
    timeout: 15_000,
  });
  return {
    exitCode: done.exitCode,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString(),
  };
}

test("every kind of package test service may be registered, and no other", () => {
  const root = mkdtempSync(join(scratch, "register-"));
  const kinds = ["first-run", "host-test", "unit-test", "effects-test"];
  const names = kinds.map((kind, n) => `jig-${kind}-${id(n)}.service`);
  const done = inChild(
    root,
    `for (const unit of ${JSON.stringify(names)}) registerPackageTestUnit(unit);\nregisterPackageTestUnit("jig-other-test-${id(9)}.service");`,
  );
  expectSpawnExit(done, 1, "register an unknown kind");
  expect(done.stderr).toContain("Invalid package test unit");
  expect(readFileSync(join(root, "units"), "utf8")).toBe(
    names.map((name) => `${name}\n`).join(""),
  );
});

test.skipIf(process.platform === "win32")(
  "a failed unit that cannot be cleared still leaves the running ones stopped",
  () => {
    const root = mkdtempSync(join(scratch, "stop-"));
    const failed = `jig-unit-test-${id(1)}.service`;
    const running = `jig-effects-test-${id(2)}.service`;
    writeFileSync(join(root, "units"), `${failed}\n${running}\n`);
    const command = join(root, "systemctl");
    writeFileSync(
      command,
      `#!${process.execPath}
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        console.log(${JSON.stringify(failed)} + " loaded failed failed");
        console.log(${JSON.stringify(running)} + " loaded active running");
      } else if (args.includes("reset-failed")) {
        console.error("reset refused");
        process.exit(1);
      } else if (args.includes("stop")) writeFileSync("stopped", args.slice(args.indexOf("--") + 1).join(" "));
      else process.exit(4);
    `,
    );
    chmodSync(command, 0o755);
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 1, "cleanup with a refused reset");
    expect(done.stderr).toContain(
      `Could not clear package test services ${failed}: reset refused`,
    );
    expect(existsSync(join(root, "stopped"))).toBe(true);
    expect(readFileSync(join(root, "stopped"), "utf8")).toBe(running);
  },
);

test("rejects invalid package test unit names even without a batch unit log", () => {
  const root = mkdtempSync(join(scratch, "register-unlogged-"));
  const badNames = [
    "",
    "jig-hub-next-dispatcher.service",
    "jig-host-test-*.service",
    "jig-first-run-.service",
    `jig-host-test-${id(0)}`,
    "--all",
  ];
  writeFileSync(
    join(root, "call.ts"),
    `import { registerPackageTestUnit } from ${JSON.stringify(module)};
    for (const unit of ${JSON.stringify(badNames)}) {
      let threw = false;
      try {
        registerPackageTestUnit(unit);
      } catch (error) {
        threw = String(error).includes("Invalid package test unit");
      }
      if (!threw) throw new Error("expected rejection for " + JSON.stringify(unit));
    }
    registerPackageTestUnit(${JSON.stringify(`jig-first-run-${id(0)}.service`)});
    `,
  );
  const env = { ...process.env };
  delete env.JIG_PACKAGE_TEST_UNITS;
  const done = Bun.spawnSync([process.execPath, "call.ts"], {
    cwd: root,
    env,
    timeout: 15_000,
  });
  expectSpawnExit(
    {
      exitCode: done.exitCode,
      stdout: done.stdout.toString(),
      stderr: done.stderr.toString(),
    },
    0,
    "reject invalid names without batch log",
  );
});
