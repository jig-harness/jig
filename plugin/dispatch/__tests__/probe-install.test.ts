/**
 * The change probe's timer: its job runs `dispatch probe --apply` every
 * minute by default from a launcher copy of its own, beside the tick's, at
 * the interval install raised to the floor under it, which install prints
 * beside the configured one; `jig upgrade`
 * refreshes it as a companion of the dispatcher's job, and leaves it out
 * where it is not installed. It carries the tick's Orca command
 * configuration, and an upgrade keeps what the installed job holds.
 */
import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { WAKE_ATTEMPTS, WAKE_SPACING_MS } from "../../shared/wake.ts";
import { jobFiles, launcherDirectory } from "../../runtime/scheduler.ts";
import { dispatchJobSpec, jiraProbeJobSpec, probeJobSpec } from "../install.ts";

describe("the change probe's job", () => {
  it("runs dispatch probe --apply every minute, from its own launcher copy", () => {
    const probe = probeJobSpec();
    const tick = dispatchJobSpec(5);
    expect(probe.args).toEqual(["dispatch", "probe", "--apply"]);
    expect([probe.name, probe.label]).toEqual([
      "jig-dispatch-probe",
      "dev.jig.dispatch-probe",
    ]);
    expect(launcherDirectory(probe)).toBe(
      join(launcherDirectory(tick), "..", "probe", "launcher"),
    );
    expect(probe.deadlineSec).toBe(
      WAKE_ATTEMPTS * ((tick.deadlineSec ?? 0) + WAKE_SPACING_MS / 1000),
    );
    const job = {
      command: ["bun", "launcher.ts", "--", ...probe.args],
      env: {},
      spec: probe,
    };
    expect(jobFiles("systemd", job)["jig-dispatch-probe.timer"]).toContain(
      "OnUnitActiveSec=1min",
    );
    expect(jobFiles("launchd", job)["dev.jig.dispatch-probe.plist"]).toContain(
      "<key>StartInterval</key><integer>60</integer>",
    );
    expect(jobFiles("cron", job).crontab).toMatch(
      /^\*\/1 \* \* \* \* .* # jig-dispatch-probe\n$/,
    );
  });

  it("carries the Orca command configuration the tick's job does", () => {
    const env = {
      ORCA_CLI_COMMAND: " /opt/orca/bin/orca ",
      ORCA_CLI_BIN_DIR: "/opt/orca/bin",
    };
    const probe = probeJobSpec(null, env);
    expect(probe.env).toEqual({
      ORCA_CLI_COMMAND: "/opt/orca/bin/orca",
      ORCA_CLI_BIN_DIR: "/opt/orca/bin",
    });
    expect(probe.env).toEqual(dispatchJobSpec(5, null, env).env ?? {});
    expect(probeJobSpec(null, {}).env).toEqual({});
  });

  it("runs Jira on its own five-minute timer and launcher", () => {
    const jira = jiraProbeJobSpec();
    expect(jira.args).toEqual(["dispatch", "probe", "--jira", "--apply"]);
    expect(jira.schedule).toEqual({ everyMinutes: 5 });
    expect(launcherDirectory(jira)).toBe(
      join(
        launcherDirectory(probeJobSpec()),
        "..",
        "..",
        "probe-jira",
        "launcher",
      ),
    );
  });
});

describe("the probe's interval at install", () => {
  it("writes the job at the installed interval", () => {
    const probe = probeJobSpec(null, {}, {}, 10);
    expect(probe.timerDescription).toBe(
      "Jig dispatcher change probe every 10 minutes",
    );
    const job = { command: ["bun", "launcher.ts"], env: {}, spec: probe };
    expect(jobFiles("cron", job).crontab).toMatch(
      /^\*\/10 \* \* \* \* .* # jig-dispatch-probe\n$/,
    );
  });

  /** `jig dispatch install`'s preview on a cron host whose last probe cost `points`, with `machine` as the machine file. */
  function preview(
    points: number | string | Record<string, unknown>,
    machine: string,
  ): string {
    const home = mkdtempSync(join(tmpdir(), "probe-install-"));
    try {
      const probeDir = join(
        home,
        ".local",
        "state",
        "jig",
        "dispatch",
        "probe",
      );
      mkdirSync(probeDir, { recursive: true });
      writeFileSync(
        join(probeDir, "state.json"),
        typeof points === "string"
          ? points
          : JSON.stringify({
              v: 1,
              probedAt: 0,
              updated: {},
              checks: {},
              slugs: {},
              ...(typeof points === "number"
                ? { spend: { points, requests: 0 } }
                : points),
            }),
      );
      const source = [
        'Object.defineProperty(process, "platform", { value: "linux" });',
        `const { installDispatch } = await import(${JSON.stringify(resolve(import.meta.dir, "../install.ts"))});`,
        `const { parseMachineConfigText } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/machine-config.ts"))});`,
        `const machine = parseMachineConfigText(${JSON.stringify(machine)}, "dispatch.yaml");`,
        "if (!machine.ok) throw new Error(machine.failure.reason);",
        'process.exit(await installDispatch({ intervalMs: null, confirm: false, uninstall: false }, "/nowhere/jig.ts", machine.value));',
      ].join("\n");
      const { ORCA_CLI_COMMAND, ORCA_CLI_BIN_DIR, ...outer } = process.env;
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env: {
          ...outer,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: join(home, ".jig"),
          // No user manager here: the scheduler is cron.
          XDG_RUNTIME_DIR: home,
        },
        timeout: 30_000,
      });
      expectSpawnExit(r, 0);
      return r.stdout.toString();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("prints the forge probe's floor beside the interval it installs, raised on cron to one a crontab line expresses", () => {
    // 60 points a run: 60 × 3,600 / 500 = 432 seconds, 8 minutes, 10 on cron.
    const out = preview(60, "change_probe:\n  forge: 1m\nrepositories: []\n");
    expect(out).toContain(
      "change probe forge: configured 1m, floor 432s, installed every 10m: raised, since its floor is 432s",
    );
    expect(out).toContain("a crontab line cannot run every 8 minutes, so 10m");
    expect(out).toMatch(/\*\/10 \* \* \* \* .*# jig-dispatch-probe/);
  });

  it("prints a floor under the configured interval without raising it", () => {
    const out = preview(2, "repositories: []\n");
    expect(out).toContain(
      "change probe forge: configured 1m, floor 15s, installed every 1m\n",
    );
    expect(out).not.toContain("raised");
  });

  it("prints each quota owner's floor where the forge probe reads with several credentials", () => {
    // Alice's run cost 30 points, bob's 60: 216 and 432 seconds, the larger binding.
    const out = preview(
      {
        spend: { points: 60, requests: 0 },
        spends: {
          "owner-alice": {
            points: 30,
            requests: 0,
            account: "GitHub account alice",
          },
          "owner-bob": {
            points: 60,
            requests: 0,
            account: "GitHub account bob",
          },
        },
      },
      "repositories: []\n",
    );
    expect(out).toContain(
      "change probe forge: configured 1m, floor 432s, installed every 10m: raised, since its floor is 432s (60 GraphQL points a run on GitHub account bob against 500 an hour",
    );
    expect(out).toContain(
      "\n  floor for GitHub account alice: 216s: 30 GraphQL points a run against 500 an hour (probe_share 0.1 of 5,000)\n",
    );
    expect(out).toContain(
      "\n  floor for GitHub account bob: 432s: 60 GraphQL points a run against 500 an hour (probe_share 0.1 of 5,000)\n",
    );
  });

  it("previews Jira's floor and rounds its separate cron timer before any scope is known", () => {
    const out = preview(
      2,
      "change_probe: { forge: false, jira: 7m }\nrepositories: []\n",
    );
    expect(out).toContain(
      "change probe jira: configured 7m, floor 300s, installed every 10m",
    );
    expect(out).toMatch(/\*\/10 \* \* \* \* .*# jig-dispatch-probe-jira/);
  });

  it("says when the last run's cost does not read, and floors at the estimate", () => {
    const out = preview("not json", "repositories: []\n");
    expect(out).toContain(
      "change probe forge: configured 1m, floor 15s, installed every 1m; the last run's cost could not be read (",
    );
    expect(out).toContain("so the floor is the estimate's");
  });
});

describe("jig upgrade's refresh", () => {
  /**
   * The refresh over the dispatcher, on a systemd that holds the jobs
   * `installed` names, each with `env` beyond its home, in a home of its own
   * and an environment without Orca's command configuration.
   */
  function refresh(
    installed: string[],
    env: Record<string, string> = {},
  ): {
    results: { target: string; outcome: string; detail: string }[];
    rewritten: [string, string, string][];
    home: string;
  } {
    const home = mkdtempSync(join(tmpdir(), "probe-refresh-"));
    try {
      const scheduler = resolve(import.meta.dir, "../../runtime/scheduler.ts");
      const source = [
        'import { mock } from "bun:test";',
        `const scheduler = await import(${JSON.stringify(scheduler)});`,
        `const installed = ${JSON.stringify(installed)};`,
        `const env = ${JSON.stringify(env)};`,
        "const rewritten = [];",
        `mock.module(${JSON.stringify(scheduler)}, () => ({`,
        "  ...scheduler,",
        '  detectScheduler: () => ({ ok: true, value: "systemd" }),',
        "  snapshotScheduler: async (_, spec) => ({ ok: true, value: {",
        '    scheduler: "systemd", spec, enabled: true, active: false, launcher: {},',
        "    files: installed.includes(spec.name)",
        '      ? scheduler.jobFiles("systemd", { command: [...scheduler.launcherCommand(scheduler.launcherDirectory(spec), {}, "/bun"), ...spec.args], env: { HOME: process.env.HOME, ...env }, spec: { ...spec, schedule: { everyMinutes: 7 } } })',
        '      : { [spec.name + ".service"]: null, [spec.name + ".timer"]: null },',
        "  } }),",
        "  rewriteJob: async (snapshot, files) => { rewritten.push([snapshot.spec.name, files[snapshot.spec.name + '.timer'], files[snapshot.spec.name + '.service']]); return { ok: true, value: undefined }; },",
        "}));",
        `const { refreshInstalled } = await import(${JSON.stringify(resolve(import.meta.dir, "../../runtime/refresh.ts"))});`,
        `const { dispatchComponent } = await import(${JSON.stringify(resolve(import.meta.dir, "../component.ts"))});`,
        "const results = await refreshInstalled([dispatchComponent]);",
        "console.log(JSON.stringify({ results, rewritten }));",
      ].join("\n");
      const { ORCA_CLI_COMMAND, ORCA_CLI_BIN_DIR, ...outer } = process.env;
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env: {
          ...outer,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: join(home, ".jig"),
        },
        timeout: 30_000,
      });
      expectSpawnExit(r, 0);
      return { ...JSON.parse(r.stdout.toString()), home };
    } catch (error) {
      rmSync(home, { recursive: true, force: true });
      throw error;
    }
  }

  it("refreshes both probe jobs beside the tick's, keeping each schedule", () => {
    const { results, rewritten, home } = refresh([
      "jig-dispatch",
      "jig-dispatch-probe",
      "jig-dispatch-probe-jira",
    ]);
    try {
      expect(results.map((r) => [r.target, r.outcome])).toEqual([
        ["jig-dispatch", "refreshed"],
        ["jig-dispatch-probe", "refreshed"],
        ["jig-dispatch-probe-jira", "refreshed"],
        ["jig-dispatch-probe-linear", "skipped"],
        ["jig-dispatch-local", "skipped"],
        ["jig-dispatch-dashboard", "skipped"],
        ["jig command", "skipped"],
      ]);
      expect(rewritten.map(([name]) => name)).toEqual([
        "jig-dispatch",
        "jig-dispatch-probe",
        "jig-dispatch-probe-jira",
      ]);
      expect(rewritten[1]?.[1]).toContain("OnUnitActiveSec=7min");
      expect(rewritten[2]?.[1]).toContain("OnUnitActiveSec=7min");
      expect(
        existsSync(
          join(
            home,
            ".local",
            "state",
            "jig",
            "dispatch",
            "probe",
            "launcher",
            "launcher.ts",
          ),
        ),
      ).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the Orca command configuration the installed probe's job carries", () => {
    const { results, rewritten, home } = refresh(
      ["jig-dispatch", "jig-dispatch-probe"],
      {
        ORCA_CLI_COMMAND: "/opt/orca/bin/orca",
        ORCA_CLI_BIN_DIR: "/opt/orca/bin",
      },
    );
    try {
      expect(results.map((r) => [r.target, r.outcome])).toContainEqual([
        "jig-dispatch-probe",
        "refreshed",
      ]);
      const service = rewritten.find(([name]) => name === "jig-dispatch-probe");
      expect(service?.[2]).toContain(
        'Environment="ORCA_CLI_COMMAND=/opt/orca/bin/orca"',
      );
      expect(service?.[2]).toContain(
        'Environment="ORCA_CLI_BIN_DIR=/opt/orca/bin"',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves the probe's job out where only the tick's is installed", () => {
    const { results, home } = refresh(["jig-dispatch"]);
    try {
      expect(
        results.map((r) => [r.target, r.outcome, r.detail]),
      ).toContainEqual(["jig-dispatch-probe", "skipped", "not installed"]);
      expect(
        results.map((r) => [r.target, r.outcome, r.detail]),
      ).toContainEqual(["jig-dispatch-probe-jira", "skipped", "not installed"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
