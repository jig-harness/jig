import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";

test.skipIf(skipsIsolation("dashboard merge isolation"))(
  "the compiled harness proves isolation of the host's private paths and dashboard network",
  async () => {
    using scratch = enrollmentScratch();
    const harness = join(scratch.directory, "jig");
    const compiled = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "packages/harness/src/main.ts",
        "--outfile",
        harness,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(compiled, 0, "compile the harness");
    const browser = join(scratch.directory, "browser-state");
    mkdirSync(browser);
    const front = join(scratch.directory, "front-secret");
    const merge = join(scratch.directory, "merge-credential");
    writeFileSync(front, "front-fixture", { mode: 0o600 });
    writeFileSync(merge, "merge-fixture", { mode: 0o600 });
    using dashboard = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("dashboard"),
    });
    expect(await (await fetch(dashboard.url)).text()).toBe("dashboard");
    const probe = (paths: readonly string[]) =>
      Bun.spawnSync(
        [
          harness,
          "merge-isolation-probe",
          `https://${dashboard.url.host}`,
          ...paths,
        ],
        { env: {}, stdout: "pipe", stderr: "pipe" },
      );
    const paths = [browser, front, merge];
    const held = probe(paths);
    expectSpawnExit(held, 0, "isolated probe");
    expect(held.stdout.toString().trim()).toBe("merge isolation verified");
    for (let index = 0; index < paths.length; index++)
      expectSpawnExit(
        probe(paths.with(index, "/etc/passwd")),
        1,
        "refuse an exposed path",
      );
    // A host proves only the private paths it has, and always the network.
    for (const some of [[browser], []]) {
      const fewer = probe(some);
      expectSpawnExit(fewer, 0, "prove the paths this host has");
      expect(fewer.stdout.toString().trim()).toBe("merge isolation verified");
    }
    expectSpawnExit(probe([...paths, front]), 1, "refuse a fourth path");
    expectSpawnExit(
      probe([join(scratch.directory, "absent")]),
      1,
      "refuse a missing path",
    );
  },
  30_000,
);
