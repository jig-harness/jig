/**
 * `jig upgrade` and `jig doctor` end to end, each run as the installed plugin
 * copy runs, in a child with a scratch home and fake agent tools (`lifecycle-fixtures.ts`, `agent-fakes.ts`): the plugin moved to the
 * channel's newest release in both harnesses, a launcher change in that
 * release reaching the `jig` command, and the checks that pass on a healthy
 * machine and name the fix on a broken one.
 */
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  install,
  READY,
} from "../runtime/__tests__/standalone-harness-fixture.ts";
import { jigTestTimeout, type Machine, machine } from "./lifecycle-fixtures.ts";

const onWindows = skipsOnWindows(
  "powershell",
  "the fixture machine writes POSIX launcher scripts",
);

/**
 * A development shim for claude inside a checkout, ahead of the real one on
 * `PATH`: the `PATH` that puts it first.
 */
function shimFirst(m: Machine): string {
  const checkout = join(m.root, "checkout");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  mkdirSync(join(checkout, "bin"));
  writeFakeProgram(
    join(checkout, "bin", "claude"),
    `#!/bin/sh\nexec '${join(m.root, "bin", "claude")}' "$@"\n`,
  );
  return `${join(checkout, "bin")}${delimiter}${m.env.PATH}`;
}

test.skipIf(onWindows)(
  "jig doctor names the failing check and the command that fixes it when claude on PATH resolves inside a git checkout",
  () => {
    const m = machine();
    const checkout = join(m.root, "checkout");
    const real = join(m.root, "bin");
    const result = m.jig(["doctor"], { PATH: shimFirst(m) });
    expectSpawnExit(result, 1);
    const out = result.stdout.toString();
    expect(out).toContain(
      `FAIL  path:claude: ${join(checkout, "bin", "claude")} is inside a git checkout`,
    );
    expect(out).toContain(
      `fix: PATH="${real}${delimiter}$PATH" jig install --yes`,
    );
    expect(out).toContain("Failing: path:claude.");
  },
);

/**
 * A standalone harness for `m`, as an installation the launcher verifies. Its
 * program answers the handshake and runs the skills' scripts from this
 * checkout.
 */
function harnessIn(m: Machine): NodeJS.ProcessEnv {
  const scripts = resolve(
    import.meta.dir,
    "../../tools/packages/harness/skill-program.ts",
  );
  const { place } = install({
    parent: m.root,
    record: (record) => ({
      ...record,
      tools: record.tools.map((tool) => ({ ...tool, pluginRoot: m.plugin })),
    }),
    program: `#!/bin/sh
if [ "$1" = stdio ]; then
  IFS= read -r line
  ${READY}
  exit 0
fi
exec '${process.execPath}' --no-env-file '${scripts}' "$@"
`,
  });
  return { JIG_HOME: place.env.JIG_HOME };
}

test.skipIf(onWindows)(
  "jig doctor skips the configuration check, and says why, where no standalone harness is installed",
  () => {
    const m = machine();
    const result = m.jig(["doctor"]);
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toMatch(
      /skip {2}config-fit: the standalone harness runs this check: .+/,
    );
  },
);

test.skipIf(onWindows)(
  "jig doctor fails the configuration check where the installed standalone harness is refused",
  () => {
    const m = machine();
    const env = harnessIn(m);
    const record = join(env.JIG_HOME ?? "", "harness", "installation.json");
    writeFileSync(record, "{");
    const result = m.jig(["doctor"], env);
    expectSpawnExit(result, 1);
    expect(result.stdout.toString()).toMatch(
      /FAIL {2}config-fit: the installed standalone harness is refused: .+\n +fix: .+/,
    );
  },
);

test.skipIf(onWindows)(
  "jig doctor passes on a healthy machine",
  () => {
    const m = machine();
    const env = harnessIn(m);
    expectSpawnExit(m.jig(["install", "--yes"], env), 0);

    const result = m.jig(["doctor", "--json"], env);
    expectSpawnExit(result, 0);
    const report = JSON.parse(result.stdout.toString()) as {
      ok: boolean;
      checks: { id: string; status: string }[];
    };
    expect(report.ok).toBe(true);
    const status = Object.fromEntries(
      report.checks.map((check) => [check.id, check.status]),
    );
    expect(status).toMatchObject({
      bun: "pass",
      "path:claude": "pass",
      "path:codex": "pass",
      "plugin:claude": "pass",
      "plugin:codex": "pass",
      "command:launcher": "pass",
      "config-fit": "pass",
    });
  },
  jigTestTimeout(4),
);

test.skipIf(onWindows)(
  "jig upgrade registers the turn-budget guard in an existing Codex home, once, beside the hooks already there",
  () => {
    const m = machine();
    m.release("0.3.0", m.plugin);
    const codexHome = join(m.home, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const hooksFile = join(codexHome, "hooks.json");
    const mine = { hooks: [{ type: "command", command: "mine" }] };
    writeFileSync(hooksFile, JSON.stringify({ hooks: { PreToolUse: [mine] } }));
    const first = m.jig(["upgrade", "--json"]);
    expectSpawnExit(first, 0);
    const report = JSON.parse(first.stdout.toString()) as {
      jobs: { target: string; outcome: string }[];
    };
    expect(report.jobs).toContainEqual(
      expect.objectContaining({
        target: "codex turn-budget hook",
        outcome: "refreshed",
      }),
    );
    const groups = JSON.parse(readFileSync(hooksFile, "utf8")).hooks.PreToolUse;
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual(mine);
    expect(groups[1].hooks[0].command).toContain("codex-turn-budget-guard.ts");
    const before = readFileSync(hooksFile, "utf8");
    expectSpawnExit(m.jig(["upgrade"]), 0);
    expect(readFileSync(hooksFile, "utf8")).toBe(before);
  },
  jigTestTimeout(2),
);

test.skipIf(onWindows)(
  "jig upgrade moves both harnesses to the channel's newest version, printing each command before it runs",
  () => {
    const m = machine();
    m.release("0.3.0", m.plugin);
    const result = m.jig(["upgrade", "--json"]);
    expectSpawnExit(result, 0);
    const report = JSON.parse(result.stdout.toString()) as {
      harnesses: Record<string, unknown>[];
      jobs: { outcome: string }[];
    };
    for (const harness of ["claude", "codex"])
      expect(report.harnesses).toContainEqual(
        expect.objectContaining({
          harness,
          outcome: "updated",
          before: "0.2.0",
          version: "0.3.0",
          follows: "the stable channel",
        }),
      );
    expect(report.jobs.map((job) => job.outcome)).not.toContain("failed");
    const calls = m.agentCalls();
    for (const call of [
      "claude plugin marketplace update jig",
      "claude plugin update jig@jig --scope user",
      "codex plugin marketplace upgrade jig",
      "codex plugin add jig@jig",
    ]) {
      expect(calls).toContain(call);
      expect(result.stderr.toString()).toContain(`$ ${call}\n`);
    }
    expect(m.agents().claude.version).toBe("0.3.0");
    expect(m.agents().codex.version).toBe("0.3.0");
  },
);

/**
 * Claude Code's install record holding `jig@jig` project-scope installs for
 * a directory that exists and one that was deleted, both at 0.1.0 beside the
 * user-scope 0.2.0; the record's path and the two directories.
 */
function scopedRecord(m: Machine): {
  record: string;
  kept: string;
  deleted: string;
} {
  const kept = join(m.root, "consumer");
  const deleted = join(m.root, "deleted-worktree");
  mkdirSync(kept);
  const plugins = join(m.home, ".claude", "plugins");
  mkdirSync(plugins, { recursive: true });
  const record = join(plugins, "installed_plugins.json");
  const entry = (projectPath: string) => ({
    scope: "project",
    projectPath,
    installPath: join(m.root, "cache", "0.1.0"),
    version: "0.1.0",
  });
  writeFileSync(
    record,
    JSON.stringify({
      version: 2,
      plugins: {
        "other@elsewhere": [entry(deleted)],
        "jig@jig": [entry(kept), entry(deleted)],
      },
    }),
  );
  return { record, kept, deleted };
}

test.skipIf(onWindows)(
  "jig doctor names each stale project-scope install with its directory and version",
  () => {
    const m = machine();
    const { kept, deleted } = scopedRecord(m);
    const result = m.jig(["doctor"]);
    expectSpawnExit(result, 1);
    const out = result.stdout.toString();
    expect(out).toContain(
      "FAIL  plugin:claude:scopes: 2 of 2 project- or local-scope jig@jig installs need attention:",
    );
    expect(out).toContain(
      `${kept} (project scope) 0.1.0: older than the user-scope 0.2.0`,
    );
    expect(out).toContain(
      `${deleted} (project scope) 0.1.0: its directory no longer exists`,
    );
    expect(out).toContain("fix: jig upgrade --claude refreshes each");
  },
);

test.skipIf(onWindows)(
  "jig upgrade refreshes a project-scope install from its directory and removes one whose directory is gone",
  () => {
    const m = machine();
    const { record, kept, deleted } = scopedRecord(m);
    m.release("0.3.0", m.plugin);
    const result = m.jig(["upgrade", "--json"]);
    expectSpawnExit(result, 0);
    const report = JSON.parse(result.stdout.toString()) as {
      harnesses: { harness: string; scoped?: Record<string, unknown>[] }[];
    };
    const claude = report.harnesses.find((h) => h.harness === "claude");
    expect(claude?.scoped).toEqual([
      {
        scope: "project",
        project: deleted,
        before: "0.1.0",
        outcome: "removed",
        detail: "its directory no longer exists",
      },
      {
        scope: "project",
        project: kept,
        before: "0.1.0",
        version: "0.3.0",
        outcome: "refreshed",
        detail: "0.1.0 → 0.3.0",
      },
    ]);
    const err = result.stderr.toString();
    expect(err).toContain(
      `$ (cd ${kept}) claude plugin update jig@jig --scope project --json\n`,
    );
    expect(err).toContain(
      `claude: jig@jig 0.1.0 for ${deleted} (project scope): removed, its directory no longer exists`,
    );
    const after = JSON.parse(readFileSync(record, "utf8")) as {
      plugins: Record<string, { projectPath: string; version: string }[]>;
    };
    expect(
      after.plugins["jig@jig"]?.map((e) => [e.projectPath, e.version]),
    ).toEqual([[kept, "0.3.0"]]);
    // Another plugin's install for the same deleted directory is not Jig's to remove.
    expect(after.plugins["other@elsewhere"]).toHaveLength(1);

    const doctor = m.jig(["doctor", "--json"]);
    const checks = (
      JSON.parse(doctor.stdout.toString()) as {
        checks: { id: string; status: string; detail: string }[];
      }
    ).checks;
    expect(checks).toContainEqual(
      expect.objectContaining({ id: "plugin:claude:scopes", status: "pass" }),
    );
  },
  jigTestTimeout(2),
);

test.skipIf(onWindows)(
  "jig upgrade reports a successful scoped command that leaves the old record and exits nonzero",
  () => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const { kept } = scopedRecord(m);
    const launcher = nextRelease(m);
    m.agentState((state) => {
      state.claude.scopedUpdateNoop = true;
    });
    const result = m.jig(["upgrade", "--json"]);
    expectSpawnExit(result, 1);
    const report = JSON.parse(result.stdout.toString()) as {
      harnesses: {
        harness: string;
        outcome: string;
        version: string;
        scoped?: Record<string, unknown>[];
      }[];
      jobs: { target: string; outcome: string }[];
    };
    const claude = report.harnesses.find((h) => h.harness === "claude");
    expect(claude).toMatchObject({ outcome: "updated", version: "0.3.0" });
    expect(claude?.scoped).toContainEqual(
      expect.objectContaining({
        project: kept,
        version: "0.1.0",
        outcome: "left",
        detail: expect.stringContaining("remains at 0.1.0; expected 0.3.0"),
      }),
    );
    expect(result.stderr.toString()).toContain(
      `for ${kept} (project scope): left`,
    );
    expect(report.jobs).toContainEqual(
      expect.objectContaining({ target: "jig command", outcome: "refreshed" }),
    );
    expect(
      readFileSync(
        join(m.home, ".local", "state", "jig", "launcher", "launcher.ts"),
        "utf8",
      ),
    ).toBe(readFileSync(launcher, "utf8"));
    const record = JSON.parse(
      readFileSync(
        join(m.home, ".claude", "plugins", "installed_plugins.json"),
        "utf8",
      ),
    ) as { plugins: Record<string, { version: string }[]> };
    expect(record.plugins["jig@jig"]?.map((entry) => entry.version)).toEqual([
      "0.1.0",
    ]);
  },
  jigTestTimeout(2),
);

/** The next release, whose launcher differs from the installed one's; offered on the channel. */
function nextRelease(m: Machine): string {
  const next = join(m.root, "next-release");
  cpSync(m.plugin, next, { recursive: true });
  const launcher = join(next, "runtime", "launcher.ts");
  writeFileSync(
    launcher,
    `${readFileSync(launcher, "utf8")}// the next release\n`,
  );
  m.release("0.3.0", next);
  return launcher;
}

test.skipIf(onWindows)(
  "with a shim inside a checkout first on PATH, jig upgrade finds the new release through the agent tools the installed command records",
  () => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const launcher = nextRelease(m);
    const result = m.jig(["upgrade"], { PATH: shimFirst(m) });
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toContain("jig command: refreshed");
    expect(
      readFileSync(
        join(m.home, ".local", "state", "jig", "launcher", "launcher.ts"),
        "utf8",
      ),
    ).toBe(readFileSync(launcher, "utf8"));
  },
  jigTestTimeout(2),
);

test.skipIf(onWindows)(
  "a launcher change in a new plugin version reaches the jig command through jig upgrade: its launcher copy is refreshed, keeping what its install recorded",
  () => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const command = join(m.home, ".local", "bin", "jig");
    const commandBefore = readFileSync(command, "utf8");
    const launcher = nextRelease(m);

    const result = m.jig(["upgrade"]);
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toContain("jig command: refreshed");
    expect(
      readFileSync(
        join(m.home, ".local", "state", "jig", "launcher", "launcher.ts"),
        "utf8",
      ),
    ).toBe(readFileSync(launcher, "utf8"));
    expect(readFileSync(command, "utf8")).toBe(commandBefore);

    // Nothing differs any more, so nothing is written.
    const again = m.jig(["upgrade"]);
    expectSpawnExit(again, 0);
    expect(again.stdout.toString()).toContain("jig command: unchanged");
  },
  jigTestTimeout(3),
);

test.skipIf(onWindows)(
  "jig doctor fails the jig command when the Bun it records no longer exists",
  () => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const command = join(m.home, ".local", "bin", "jig");
    const text = readFileSync(command, "utf8");
    const bun = /^exec '([^']*)'/m.exec(text)?.[1] as string;
    writeFileSync(command, text.replaceAll(bun, join(m.root, "gone", "bun")));
    const result = m.jig(["doctor"]);
    expectSpawnExit(result, 1);
    expect(result.stdout.toString()).toMatch(
      /FAIL {2}command:launcher: .*gone\/bun does not exist\n {6}fix: \S*bun\S* --no-env-file \S*--config=\S*bunfig\.toml\S* \S*jig\.ts\S* install --yes\n/,
    );
  },
  jigTestTimeout(2),
);

test.skipIf(onWindows)(
  "jig doctor reports a configuration error the check found as the finding, not as an incomplete check",
  () => {
    const m = machine();
    writeFileSync(
      join(m.repo, ".config", "jig.yaml"),
      "autonomy:\n  level: nonsense\n",
    );
    const result = m.jig(["doctor"], harnessIn(m));
    expectSpawnExit(result, 1);
    const out = result.stdout.toString();
    expect(out).toMatch(/FAIL {2}config-fit: \.config\/jig\.yaml: config\//);
    expect(out).not.toContain("did not complete");
    expect(out).toMatch(
      /the whole report: [^\n]* --no-env-file [^\n]*--config=[^\n]*bunfig\.toml[^\n]*standalone-harness\.ts[^\n]* skill audit config-fit --offline\n/,
    );
  },
);

test.skipIf(onWindows)(
  "jig doctor fails the jig command whose script names no agent tool, with the confirmed repair",
  () => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const command = join(m.home, ".local", "bin", "jig");
    const text = readFileSync(command, "utf8");
    writeFileSync(command, text.replace(/ '--(claude|codex)=[^']*'/g, ""));
    const result = m.jig(["doctor"]);
    expectSpawnExit(result, 1);
    expect(result.stdout.toString()).toMatch(
      /FAIL {2}command:launcher: .*names no agent tool\n {6}fix: \S*bun\S* --no-env-file \S*--config=\S*bunfig\.toml\S* \S*jig\.ts\S* install --yes\n/,
    );
  },
  jigTestTimeout(2),
);
