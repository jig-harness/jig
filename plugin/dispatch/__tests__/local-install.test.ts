/**
 * The local loop's timer: `jig dispatch install` writes it beside the
 * tick's, at `local_loop.interval` or `--local-interval` in seconds on
 * launchd and systemd and at whole minutes on cron, which the install says;
 * `local_loop: false` removes it. The machine file's `local_loop` reads as
 * a flag or a mapping with its interval.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { WAKE_ATTEMPTS, WAKE_SPACING_MS } from "../../shared/wake.ts";
import { jobFiles, launcherDirectory } from "../../runtime/scheduler.ts";
import {
  dispatchJobSpec,
  localIntervalNote,
  localJobSpec,
} from "../install.ts";
import { localLoopSettings } from "../lib/local-loop-config.ts";
import { type World, world } from "./fixtures.ts";
import { account, machineFile } from "./launch-fixtures.ts";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

function job(seconds: number) {
  const spec = localJobSpec(seconds);
  return { command: ["bun", "launcher.ts", "--", ...spec.args], env: {}, spec };
}

describe("the local loop's job", () => {
  it("runs dispatch local --apply from its own launcher copy, with the probe's deadline", () => {
    const spec = localJobSpec();
    const tick = dispatchJobSpec(5);
    expect(spec.args).toEqual(["dispatch", "local", "--apply"]);
    expect([spec.name, spec.label]).toEqual([
      "jig-dispatch-local",
      "dev.jig.dispatch-local",
    ]);
    expect(spec.schedule).toEqual({ everySeconds: 30 });
    expect(launcherDirectory(spec)).toBe(
      join(launcherDirectory(tick), "..", "local", "launcher"),
    );
    expect(spec.deadlineSec).toBe(
      WAKE_ATTEMPTS * ((tick.deadlineSec ?? 0) + WAKE_SPACING_MS / 1000),
    );
  });

  it("is written on each scheduler: seconds on launchd and systemd, whole minutes on cron", () => {
    const timer = jobFiles("systemd", job(30))["jig-dispatch-local.timer"];
    expect(timer).toContain("OnActiveSec=30s\nOnUnitActiveSec=30s");
    expect(timer).toContain("AccuracySec=1s");
    expect(
      jobFiles("launchd", job(30))["dev.jig.dispatch-local.plist"],
    ).toContain("<key>StartInterval</key><integer>30</integer>");
    expect(jobFiles("cron", job(30)).crontab).toMatch(
      /^\*\/1 \* \* \* \* .* # jig-dispatch-local\n$/,
    );
    expect(jobFiles("cron", job(90)).crontab).toMatch(/^\*\/2 \* \* \* \* /);
    expect(jobFiles("cron", job(420)).crontab).toMatch(/^\*\/10 \* \* \* \* /);
    // The longest interval the loop takes still has a crontab line.
    expect(jobFiles("cron", job(3600)).crontab).toMatch(/^0 \*\/1 \* \* \* /);
  });

  it("says, on cron alone, the whole minutes it installed beside the interval configured", () => {
    expect(localIntervalNote("cron", 30_000)).toBe(
      "The local loop is installed every 1 minute on cron, which has whole minutes only; its configured interval is 30s.",
    );
    expect(localIntervalNote("cron", 90_000)).toContain("every 2 minutes");
    expect(localIntervalNote("systemd", 30_000)).toBeNull();
    expect(localIntervalNote("launchd", 30_000)).toBeNull();
  });
});

describe("jig dispatch install and the local loop", () => {
  function fresh(extra: Record<string, unknown> = {}): World {
    const w = world();
    current = w;
    machineFile(w, [account(w, "a", "a@example.com")], extra);
    return w;
  }

  it("previews the loop's job beside the tick's, at the machine file's interval or --local-interval", async () => {
    const w = fresh({ local_loop: { interval: "45s" } });
    const r = await w.dispatch(["install"]);
    expectSpawnExit(r, 0);
    expect(r.stdout).toMatch(/jig[-.]dispatch[-.]local/);
    expect(r.stdout).toContain("local");
    expect(r.stdout).toMatch(
      /OnUnitActiveSec=45s|StartInterval<\/key><integer>45<|\*\/1 \* \* \* \* .*jig-dispatch-local/,
    );
    const flagged = await w.dispatch(["install", "--local-interval", "20s"]);
    expectSpawnExit(flagged, 0);
    expect(flagged.stdout).toMatch(
      /OnUnitActiveSec=20s|StartInterval<\/key><integer>20<|\*\/1 \* \* \* \* .*jig-dispatch-local/,
    );
  });

  it("previews the loop's removal when the machine file sets local_loop: false", async () => {
    const w = fresh({ local_loop: false });
    const r = await w.dispatch(["install"]);
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("the jig-dispatch-local job is removed");
    expect(r.stdout).not.toContain("The local loop is installed every");
  });

  it("refuses a --local-interval under ten seconds, over an hour, or not in whole seconds", async () => {
    const w = fresh();
    const short = await w.dispatch(["install", "--local-interval", "5s"]);
    expectSpawnExit(short, 2);
    expect(short.stderr).toContain("at least 10s");
    const long = await w.dispatch(["install", "--local-interval", "61m"]);
    expectSpawnExit(long, 2);
    expect(long.stderr).toContain("at most 1h");
    for (const value of ["30.5s", "1500ms"]) {
      const fraction = await w.dispatch(["install", "--local-interval", value]);
      expectSpawnExit(fraction, 2);
      expect(fraction.stderr).toContain("whole seconds, minutes or hours");
    }
  });

  it.skipIf(process.platform !== "linux")(
    "prints the minutes cron installs beside the configured interval",
    async () => {
      const w = fresh({ local_loop: { interval: "30s" } });
      // No systemd user manager here: the scheduler is cron.
      const runtime = mkdtempSync(join(tmpdir(), "local-cron-"));
      try {
        const r = await w.dispatch(["install"], undefined, {
          XDG_RUNTIME_DIR: runtime,
        });
        expectSpawnExit(r, 0);
        expect(r.stdout).toContain("Scheduler preview (cron)");
        expect(r.stdout).toContain(
          "The local loop is installed every 1 minute on cron, which has whole minutes only; its configured interval is 30s.",
        );
      } finally {
        rmSync(runtime, { recursive: true, force: true });
      }
    },
  );
});

describe("the machine file's local_loop", () => {
  it("reads as a flag or a mapping with its interval, 30 seconds by default", () => {
    const read = (value: unknown) => {
      const settings = localLoopSettings(value);
      return settings.ok ? settings.value : settings.failure.reason;
    };
    expect(read(undefined)).toEqual({ enabled: true, intervalMs: 30_000 });
    expect(read(true)).toEqual({ enabled: true, intervalMs: 30_000 });
    expect(read(false)).toEqual({ enabled: false, intervalMs: 30_000 });
    expect(read(null)).toContain("must not be empty");
    expect(read({ interval: "1m" })).toEqual({
      enabled: true,
      intervalMs: 60_000,
    });
    // An hour is the longest: a crontab line runs it every hour.
    expect(read({ interval: "1h" })).toEqual({
      enabled: true,
      intervalMs: 3_600_000,
    });
  });

  it("refuses an interval under ten seconds, over an hour or not whole, an unknown key and another value", () => {
    const reason = (value: unknown) => {
      const read = localLoopSettings(value);
      return read.ok ? null : read.failure.reason;
    };
    expect(reason({ interval: "5s" })).toContain("at least 10s");
    expect(reason({ interval: "61m" })).toContain("at most 1h");
    expect(reason({ interval: "2h" })).toContain("at most 1h");
    expect(reason({ interval: "30.5s" })).toContain(
      "whole seconds, minutes or hours",
    );
    expect(reason({ every: "30s" })).toContain("unknown key");
    expect(reason("30s")).toContain("must be true, false or a mapping");
    expect(reason({ interval: "soon" })).toContain(
      "whole seconds, minutes or hours",
    );
    expect(reason({ interval: null })).toContain("must not be empty");
  });
});
