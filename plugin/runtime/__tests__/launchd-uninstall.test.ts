/**
 * The uninstall commands of the dispatcher, its dashboard reader, resource
 * collection and the hub remove a launchd job whose plist is not UTF-8, and
 * a removal that fails puts the plist back byte for byte. Each case runs the
 * real entry point in a child with a home of its own, `process.platform`
 * reading `darwin` and a fake `launchctl` on `PATH`, so no job of the host
 * running the tests is read or touched.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { dashboardJobSpec } from "../../dispatch/dashboard-install.ts";
import { dispatchJobSpec, probeJobSpec } from "../../dispatch/install.ts";
import { gcJobSpec } from "../../gc/job-spec.ts";
import { hubJobSpec } from "../../hub/process/install.ts";
import { dump } from "../../shared/yaml.ts";

const plugin = resolve(import.meta.dir, "../..");

/** A caller of the removal: its jobs' labels, its entry point and what its rollback says. */
interface Caller {
  labels: string[];
  call: string;
  restored: string;
}

const CALLERS: Record<string, Caller> = {
  dispatch: {
    labels: [dispatchJobSpec(5).label, probeJobSpec().label],
    call: `(await import(${JSON.stringify(join(plugin, "dispatch/install.ts"))})).installDispatch({ intervalMs: null, confirm: true, uninstall: true }, script, null)`,
    restored: "the previous scheduler jobs are restored",
  },
  dashboard: {
    labels: [dashboardJobSpec().label],
    call: `(await import(${JSON.stringify(join(plugin, "dispatch/dashboard-install.ts"))})).dashboardInstall(true, true, script)`,
    restored: "previous dashboard job restored",
  },
  gc: {
    labels: [gcJobSpec().label],
    call: `(await import(${JSON.stringify(join(plugin, "gc/install.ts"))})).install({ repository: repo, script, confirm: true, uninstall: true, machine: true })`,
    restored: "machine configuration and previous scheduler job restored",
  },
  hub: {
    labels: [hubJobSpec().label],
    call: `(await import(${JSON.stringify(join(plugin, "hub/process/install.ts"))})).installHub({ confirm: true, remove: true, machine: true, script })`,
    restored: "the previous job is restored",
  },
};

/** A launchd job whose `<string>` holds a byte that is not UTF-8. */
function undecodablePlist(label: string): Buffer {
  return Buffer.concat([
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>Note</key><string>caf`,
    ),
    Buffer.from([0xe9]),
    Buffer.from("</string></dict></plist>\n"),
  ]);
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/**
 * A home whose LaunchAgents hold `caller`'s jobs as undecodable plists, all
 * loaded as far as the fake `launchctl` answers. `failBootout` names the
 * label whose `bootout` the fake refuses.
 */
function fixture(caller: Caller, failBootout: string | null) {
  const root = mkdtempSync(join(tmpdir(), "launchd-uninstall-"));
  roots.push(root);
  const home = join(root, "home");
  const jigHome = join(home, ".jig");
  const agents = join(home, "Library", "LaunchAgents");
  const bin = join(root, "bin");
  const calls = join(root, "launchctl.log");
  for (const dir of [agents, bin, jigHome, join(root, "repo")])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(jigHome, "jig.yaml"), dump({ gc: { repositories: [] } }));
  const plists = caller.labels.map((label) => {
    const path = join(agents, `${label}.plist`);
    const bytes = undecodablePlist(label);
    writeFileSync(path, bytes, { mode: 0o600 });
    return { label, path, bytes };
  });
  writeFakeProgram(
    join(bin, "launchctl"),
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
const label = (args[1] ?? "").split("/").at(-1);
const loaded = ${JSON.stringify(caller.labels)};
// launchctl print exits 113 for a service it does not know.
if (args[0] === "print") process.exit(loaded.includes(label) ? 0 : 113);
if (args[0] === "bootout" && label === ${JSON.stringify(failBootout)}) {
  console.error("Boot-out failed: 5: Input/output error");
  process.exit(5);
}
`,
  );
  // The running jig.ts, as the installed plugin copy holds it: outside every checkout.
  writeFileSync(join(root, "jig.ts"), "");
  const driver = join(root, "driver.ts");
  writeFileSync(
    driver,
    `Object.defineProperty(process, "platform", { value: "darwin" });
const script = ${JSON.stringify(join(root, "jig.ts"))};
const repo = ${JSON.stringify(join(root, "repo"))};
try {
  process.exit(await ${caller.call});
} catch (error) {
  console.error(error?.message ?? String(error));
  process.exit(typeof error?.code === "number" ? error.code : 1);
}
`,
  );
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("JIG_") &&
        !key.startsWith("LOCK_") &&
        !key.startsWith("DRIVE_PR_") &&
        !key.startsWith("ORCA_"),
    ),
  );
  const run = () =>
    Bun.spawnSync([process.execPath, driver], {
      cwd: root,
      env: {
        ...inherited,
        HOME: home,
        JIG_HOME: jigHome,
        // The fake's `#!/usr/bin/env bun` finds the running Bun even when the
        // suite was started by an absolute path.
        PATH: [bin, dirname(process.execPath), process.env.PATH].join(
          delimiter,
        ),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    });
  const launchctl = () =>
    existsSync(calls) ? readFileSync(calls, "utf8").split("\n") : [];
  return { plists, run, launchctl };
}

const uid = process.getuid?.();

describe.skipIf(process.platform === "win32")(
  "uninstalling a launchd job whose plist is not UTF-8",
  () => {
    test.each(Object.keys(CALLERS))(
      "%s: the uninstall removes the job",
      (name) => {
        const caller = CALLERS[name] as Caller;
        const f = fixture(caller, null);
        expectSpawnExit(f.run(), 0);
        for (const plist of f.plists) {
          expect(existsSync(plist.path)).toBe(false);
          expect(f.launchctl()).toContain(`bootout gui/${uid}/${plist.label}`);
        }
      },
    );

    test.each(Object.keys(CALLERS))(
      "%s: a removal that fails puts the plist back byte for byte",
      (name) => {
        const caller = CALLERS[name] as Caller;
        const failing = caller.labels.at(-1) as string;
        const f = fixture(caller, failing);
        const result = f.run();
        expectSpawnExit(result, 1);
        expect(result.stderr.toString()).toContain("Boot-out failed");
        expect(result.stderr.toString()).toContain(caller.restored);
        expect(f.launchctl()).toContain(`bootout gui/${uid}/${failing}`);
        for (const plist of f.plists)
          expect(Buffer.compare(readFileSync(plist.path), plist.bytes)).toBe(0);
      },
    );

    test("dispatch: a job removed before a later one fails is written back from its bytes", () => {
      const caller = CALLERS.dispatch as Caller;
      const [removed, failing] = caller.labels as [string, string];
      const f = fixture(caller, failing);
      expectSpawnExit(f.run(), 1);
      const plist = f.plists[0] as (typeof f.plists)[number];
      const calls = f.launchctl();
      // Booted out by the removal, then again by the rollback before it loads the file back.
      expect(
        calls.filter((call) => call === `bootout gui/${uid}/${removed}`),
      ).toHaveLength(2);
      expect(calls).toContain(`bootstrap gui/${uid} ${plist.path}`);
      expect(Buffer.compare(readFileSync(plist.path), plist.bytes)).toBe(0);
    });
  },
);
