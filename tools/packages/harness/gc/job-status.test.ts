/**
 * `jig status` reads a job's schedule back from what the scheduler holds:
 * each form `jobFiles` writes must read back as the schedule it was written
 * from, on every scheduler.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { gcJobSpec } from "../../../../packages/harness/src/gc/job-spec.ts";
import {
  describeSchedule,
  installedSchedule,
  nextRun,
} from "../../../../packages/harness/src/gc/scheduler/job-status.ts";
import type { JobSpec } from "../../../../packages/harness/src/gc/scheduler/job-spec.ts";
import { intervalSeconds } from "../../../../packages/harness/src/gc/scheduler/schedule-forms.ts";
import {
  jobFiles,
  type Scheduler,
} from "../../../../packages/harness/src/gc/scheduler/scheduler.ts";

const SCHEDULERS: Scheduler[] = ["systemd", "launchd", "cron"];

/** A job that runs every `everyMinutes` minutes. */
const everyMinutes = (minutes: number): JobSpec => ({
  ...gcJobSpec(),
  name: "jig-timed",
  label: "dev.jig.timed",
  args: ["timed"],
  schedule: { everyMinutes: minutes },
});

/** A job that runs every `seconds` seconds. */
const everySeconds = (seconds: number): JobSpec => ({
  ...everyMinutes(1),
  schedule: { everySeconds: seconds },
});

/** The file of the job that holds its schedule, as the scheduler keeps it. */
function scheduleText(scheduler: Scheduler, spec: JobSpec): string {
  const files = jobFiles(scheduler, {
    command: ["bun", "launcher.ts"],
    env: {},
    spec,
  });
  return scheduler === "systemd"
    ? (files[`${spec.name}.timer`] as string)
    : scheduler === "launchd"
      ? (files[`${spec.label}.plist`] as string)
      : (files.crontab as string);
}

test.each(SCHEDULERS)(
  "each schedule the %s job is written with reads back as itself",
  (scheduler) => {
    for (const spec of [
      gcJobSpec(4),
      gcJobSpec(0),
      gcJobSpec(23),
      everyMinutes(5),
      everyMinutes(30),
      everyMinutes(120),
    ])
      expect([
        spec.schedule,
        installedSchedule(scheduler, scheduleText(scheduler, spec)),
      ]).toEqual([spec.schedule, spec.schedule]);
  },
);

test.each(SCHEDULERS)(
  "a job every so many seconds reads back as the interval %s runs, and is rewritten as written",
  (scheduler) => {
    for (const [seconds, cronMinutes] of [
      [30, 1],
      [45, 1],
      [90, 2],
      [420, 10],
    ] as const) {
      const spec = everySeconds(seconds);
      const text = scheduleText(scheduler, spec);
      const read = installedSchedule(scheduler, text);
      // launchd keeps seconds alone, so a whole number of minutes reads back as minutes.
      expect(read === null ? null : intervalSeconds(read)).toBe(
        scheduler === "cron" ? cronMinutes * 60 : seconds,
      );
      // A refresh rewrites the job from the schedule it reads back.
      expect(
        scheduleText(scheduler, { ...spec, schedule: read ?? spec.schedule }),
      ).toBe(text);
    }
  },
);

test("a job text in no form install writes has no schedule", () => {
  for (const scheduler of SCHEDULERS)
    expect(installedSchedule(scheduler, "edited by hand")).toBeNull();
});

/** A local wall-clock time as the instant it names. */
const local = (wall: string) =>
  Temporal.PlainDateTime.from(wall)
    .toZonedDateTime(Temporal.Now.timeZoneId())
    .toInstant();

test("a daily job runs next at its hour today, or tomorrow once it has passed", () => {
  const morning = local("2026-11-01T03:59");
  expect(nextRun({ hour: 4 }, morning)?.epochMilliseconds).toBe(
    local("2026-11-01T04:00").epochMilliseconds,
  );
  const onTheHour = local("2026-11-01T04:00");
  expect(nextRun({ hour: 4 }, onTheHour)?.epochMilliseconds).toBe(
    local("2026-11-02T04:00").epochMilliseconds,
  );
  expect(nextRun({ everyMinutes: 5 }, morning)).toBeNull();
});

test("schedules read in words", () => {
  expect(describeSchedule({ hour: 4 })).toBe("daily at 04:00");
  expect(describeSchedule({ everyMinutes: 1 })).toBe("every 1 minute");
  expect(describeSchedule({ everyMinutes: 5 })).toBe("every 5 minutes");
  expect(describeSchedule({ everySeconds: 30 })).toBe("every 30 seconds");
});

test("tomorrow's hour is the configured one after the clocks skipped today's", () => {
  // 2026-03-08 is the spring-forward day in New York: 02:00 does not exist,
  // so today's 02:00 runs at 03:00, which has passed by noon.
  const script = `
    import { nextRun } from ${JSON.stringify(join(import.meta.dir, "../../../../packages/harness/src/gc/scheduler/job-status.ts"))};
    const zone = Temporal.Now.timeZoneId();
    const noon = Temporal.PlainDateTime.from("2026-03-08T12:00").toZonedDateTime(zone);
    const next = nextRun({ hour: 2 }, noon.toInstant()).toZonedDateTimeISO(zone);
    console.log(JSON.stringify([next.day, next.hour]));
  `;
  const result = Bun.spawnSync(["bun", "-e", script], {
    env: { ...process.env, TZ: "America/New_York" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  expect(JSON.parse(result.stdout.toString())).toEqual([9, 2]);
});
