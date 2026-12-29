import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { harnessEnv, scheduledZone } from "./harness-env.ts";
import { stateInodeCheck } from "../../../../packages/harness/src/shared/fixture-health.ts";
import {
  readReceipt,
  receiptPaths,
} from "../../../../packages/harness/src/gc/receipts.ts";

test.each([
  [99, "fail"],
  [100, "pass"],
  [0, "fail"],
  [1000, "pass"],
] as const)(
  "state filesystem with %i of 1000 free inodes is %s",
  (ffree, status) => {
    const check = stateInodeCheck(() => ({ files: 1000, ffree }));
    expect(check).toMatchObject({
      id: "gc:state-inodes",
      status,
    });
    expect(check.detail).toContain("free inodes");
    if (status === "fail") {
      expect(check.detail).toContain("10% warning threshold");
      expect(check.fix).toContain("Free inodes");
    }
  },
);

test("filesystems without an inode count are reported as unsupported", () => {
  expect(stateInodeCheck(() => ({ files: 0, ffree: 0 }))).toMatchObject({
    id: "gc:state-inodes",
    status: "skip",
  });
});

test("scheduledZone stays on the same weekday across every UTC hour boundary", () => {
  for (let hour = 0; hour < 24; hour++) {
    const start = Temporal.Instant.from(
      `2026-12-20T${String(hour).padStart(2, "0")}:59:59.999Z`,
    );
    const { tz, weekday } = scheduledZone(start);
    const later = start.add({ minutes: 5 }).toZonedDateTimeISO(tz);
    expect(later.dayOfWeek % 7).toBe(weekday);
  }
});

test.each([
  [false, "report-only", "1"],
  [true, "no scratch collection plan", "1"],
  [true, "no scratch collection plan", "2"],
] as const)(
  "scheduled collection mode %s with two registrations fails when it has %s and a limit of %s",
  (collect, reason, limit) => {
    const home = mkdtempSync(join(tmpdir(), "fixture-health-"));
    const state = join(home, ".local", "state", "jig");
    const store = join(state, "test-fixtures-v1");
    for (const name of ["first", "second"])
      mkdirSync(join(store, name), { recursive: true });
    const { tz, weekday: today } = scheduledZone();
    const collectDay = collect ? today : (today + 1) % 7;
    const config = join(home, ".jig");
    mkdirSync(config);
    writeFileSync(
      join(config, "jig.yaml"),
      `gc: {collect_day: ${collectDay}, min_free_bytes: 0}`,
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
        resolve(import.meta.dir, "../../../../packages/harness/src/main.ts"),
        "gc",
        "--scheduled",
        "--json",
      ],
      {
        cwd: home,
        timeout: 15000,
        env: harnessEnv({
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: config,
          JIG_USER_LAYER: undefined,
          JIG_GC_HEAVY_LOCK: undefined,
          JIG_TEST_FIXTURE_REGISTRY_LIMIT: limit,
          RESOURCE_LOCK_BYPASS: "1",
          TZ: tz,
        }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 1);
    const path = receiptPaths(join(state, "gc"))[0];
    if (path === undefined)
      throw new Error("The scheduled run did not write a receipt");
    const receipt = readReceipt(path);
    expect(receipt).toMatchObject({
      ok: true,
      value: {
        collect,
        exitStatus: 1,
        failure: {
          code: "fixture-registry-over-limit",
          reason: expect.stringContaining(reason),
        },
      },
    });
  },
);

test.each([
  ["2", "fail"],
  ["3", "pass"],
] as const)(
  "the doctor's check of two registrations against a limit of %s is a %s",
  (limit, status) => {
    const home = mkdtempSync(join(tmpdir(), "fixture-doctor-"));
    for (const name of ["first", "second"])
      mkdirSync(join(home, ".local/state/jig/test-fixtures-v1", name), {
        recursive: true,
      });
    const health = resolve(
      import.meta.dir,
      "../../../../packages/harness/src/shared/fixture-health.ts",
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { fixtureRegistryCheck } from ${JSON.stringify(health)};
         console.log(JSON.stringify(fixtureRegistryCheck()));`,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          JIG_TEST_FIXTURE_REGISTRY_LIMIT: limit,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      id: "gc:fixture-registry",
      status,
      detail: expect.stringContaining(`holds 2 of ${limit} registrations`),
    });
  },
);
