import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personEnv } from "../../../packages/harness/src/agent-env.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { jobFiles } from "../../../packages/harness/src/gc/scheduler/scheduler.ts";
import type { Publisher } from "../../../packages/harness/src/models/upkeep/publishers.ts";
import {
  keptObservations,
  keptResult,
  modelUpkeepDir,
} from "../../../packages/harness/src/models/upkeep/records.ts";
import { runModelUpkeep } from "../../../packages/harness/src/models/upkeep/run.ts";
import { modelJobSpec } from "../../../packages/harness/src/models/upkeep/timer.ts";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";

const catalog = new URL(
  "../../../packages/harness/src/models/catalog.yaml",
  import.meta.url,
);

const publisher: Publisher = {
  source: "https://example.com/model-lifecycle",
  maker: "Anthropic",
  supplier: "anthropic",
  coverage: "lifecycle",
  parse: (body) =>
    body === "fixture notice"
      ? [{ model: "claude-fixture-1", retiresOn: "2030-02-19" }]
      : [],
};

const listing: Publisher = {
  source: "https://example.com/model-list",
  maker: "Anthropic",
  supplier: "anthropic",
  coverage: "model-list",
  parse: () => [{ model: "claude-fixture-added" }],
};

test("a daily check records its evidence and result without changing inputs", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-model-check-"));
  try {
    const frozenClock = join(home, "fixture-clock.ts");
    writeFileSync(
      frozenClock,
      `
      Temporal.Now.instant = () => Temporal.Instant.from("2030-01-24T12:00:00Z");
      globalThis.fetch = () => { throw new Error("a cached fixture must not use the network"); };
    `,
    );
    const settings = join(home, "host.json");
    const profiles = join(home, "models.yaml");
    const configured = JSON.stringify({
      runners: [{ kind: "claude", model: "claude-fixture-1" }],
      defaults: { review: "preview" },
      assignments: { pickup: "standard" },
      accounts: [{ name: "fixture" }],
    });
    const overlay =
      "version: 1\nmodels:\n  claude-opus-5-5:\n    name: Installation Opus\n";
    writeFileSync(profiles, overlay);
    writeFileSync(settings, configured);
    const shippedBefore = readFileSync(catalog, "utf8");
    let requests = 0;
    const fetchImpl = (async () => {
      requests++;
      return new Response("fixture notice");
    }) as unknown as typeof fetch;
    const input = {
      home,
      day: "2030-01-24",
      publishers: [{ ...publisher, onlyModel: "claude-fixture-1" }, listing],
      fetchImpl,
    };
    const ledger = join(home, "outbound.sqlite");
    const run = (runnersFile?: string) =>
      withLedgerPath(ledger, () =>
        runModelUpkeep({
          ...input,
          ...(runnersFile === undefined ? {} : { runnersFile }),
        }),
      );
    const baseline = await run();
    expect(baseline).toMatchObject({ ok: true, value: { newWarnings: [] } });
    const first = await run(settings);
    const repeated = await run(settings);
    const warning = {
      maker: "Anthropic",
      supplier: "anthropic",
      model: "claude-fixture-1",
      source: publisher.source,
      retiresOn: "2030-02-19",
      observedOn: input.day,
    };
    expect(first).toMatchObject({
      ok: true,
      value: { reused: false, newWarnings: [warning] },
    });
    expect(repeated).toMatchObject({
      ok: true,
      value: { reused: true, newWarnings: [] },
    });
    const cli = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--preload",
        frozenClock,
        "packages/harness/src/main.ts",
        "model-check",
        "--runner-settings",
        settings,
        "--json",
      ],
      env: { ...personEnv(process.env), JIG_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(cli, 0);
    expect(JSON.parse(cli.stdout.toString())).toMatchObject({
      newWarnings: [],
      warnings: [warning],
      reused: true,
    });
    await run();
    expect(await run(settings)).toMatchObject({
      ok: true,
      value: { newWarnings: [] },
    });
    const display = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--preload",
        frozenClock,
        "packages/harness/src/main.ts",
        "model-check",
        "--runner-settings",
        settings,
      ],
      env: { ...personEnv(process.env), JIG_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(display, 0);
    expect(display.stdout.toString()).toContain("Retirement warning on record");
    expect(display.stdout.toString()).not.toContain("WARNING ");
    expect(display.stdout.toString()).toContain(
      "added Anthropic claude-fixture-added",
    );
    expect(requests).toBe(2);
    const dir = modelUpkeepDir(home);
    const stored = keptObservations(dir);
    expect(stored?.schema).toBe("jig-model-observations/v1");
    expect(
      stored?.reads.map(({ observation }) => ({
        source: observation.source,
        status: observation.status,
        observedOn: observation.observedOn,
      })),
    ).toEqual([
      { source: publisher.source, status: "fresh", observedOn: input.day },
      { source: listing.source, status: "fresh", observedOn: input.day },
    ]);
    expect(keptResult(dir)).toMatchObject({
      schema: "jig-model-check-result/v1",
      day: input.day,
      runnersChecked: true,
      lifecycleMissing: expect.arrayContaining(["anthropic"]),
      warnings: [warning],
    });
    expect(readFileSync(catalog, "utf8")).toBe(shippedBefore);
    expect(readFileSync(profiles, "utf8")).toBe(overlay);
    expect(readFileSync(settings, "utf8")).toBe(configured);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("model-check is a distinct harness command and its timer points at that command", () => {
  const cli = Bun.spawnSync({
    cmd: [
      process.execPath,
      "packages/harness/src/main.ts",
      "model-check",
      "--help",
    ],
    env: personEnv(process.env),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(cli, 0);
  expect(cli.stdout.toString()).toContain("usage: jig model-check");

  const spec = modelJobSpec("/fixture/jig home", "/fixture/host.json");
  const files = jobFiles("systemd", {
    spec,
    command: ["/fixture/jig", ...spec.args],
    env: spec.env ?? {},
  });
  expect(spec.schedule).toEqual({ hour: 4 });
  expect(files["jig-model-check.service"]).toContain(
    '"/fixture/jig" "model-check" "--runner-settings" "/fixture/host.json"',
  );
});

test("conflicting publisher dates remain evidence without issuing a warning", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-model-conflict-"));
  try {
    const first = {
      ...publisher,
      parse: () => [{ model: "claude-opus-5-5", retiresOn: "2027-01-19" }],
    };
    const second = {
      ...first,
      source: "https://example.net/model-lifecycle",
      parse: () => [{ model: "claude-opus-5-5", retiresOn: "2027-01-20" }],
    };
    const fetchImpl = (async () =>
      new Response("fixture notice")) as unknown as typeof fetch;
    const result = await withLedgerPath(join(home, "outbound.sqlite"), () =>
      runModelUpkeep({
        home,
        publishers: [first, second],
        day: "2026-12-24",
        fetchImpl,
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        newWarnings: [],
        result: {
          conflictingNotices: [
            { retiresOn: "2027-01-19" },
            { retiresOn: "2027-01-20" },
          ],
        },
      },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
