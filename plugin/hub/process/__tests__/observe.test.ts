/**
 * The serve process's observer: an optional sink is wired or refused. A
 * collector or a monitor that is set gets an export or a heartbeat when
 * the hub starts; one that cannot be reached turns `health` degraded and
 * fails `jig doctor hub`, and one that answers passes it. `health` is
 * served to hosts and on the feed listener, and `health.json` holds what
 * the doctor reads.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentMs } from "../../../shared/time.ts";
import type { HealthReport } from "../../core/health.ts";
import type { UnitContext } from "../../core/unit.ts";
import { observeDoctorChecks } from "../doctor-observe.ts";
import { readHealthRecord } from "../health-record.ts";
import { processObservability } from "../observability.ts";
import { type HubObserver, hubObserver } from "../observe.ts";
import type { ObservabilitySettings } from "../settings-observability.ts";
import type { HubSettings } from "../settings.ts";
import { openHubSqlite } from "../sqlite.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The record `health.json` holds; null when there is none or it cannot be read. */
function readRecord(database: string) {
  const read = readHealthRecord(database);
  return read.ok ? read.value : null;
}

const CONTEXT: UnitContext = {
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A fetch that cannot connect, as an unreachable collector answers. */
const refused: Fetch = async () => {
  throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
};

function settingsFor(
  database: string,
  observability: ObservabilitySettings,
): HubSettings {
  return {
    path: join(database, "settings.yaml"),
    user: "jig-hub",
    database,
    host: [{ host: "127.0.0.1", port: 0 }],
    webhooks: { host: "127.0.0.1", port: 0 },
    webhookSources: { github: null, linear: null },
    secrets: join(database, "secrets"),
    feed: { socket: join(database, "feed.sock"), group: null },
    observability,
  };
}

function observer(observability: ObservabilitySettings, fetchImpl: Fetch) {
  const database = mkdtempSync(join(tmpdir(), "hub-observe-"));
  const opened = openHubSqlite(join(database, "hub.sqlite"));
  if (!opened.ok) throw new Error(opened.failure.reason);
  const settings = settingsFor(database, observability);
  const lines: string[] = [];
  const watched = hubObserver({
    settings,
    sqlite: opened.value,
    clock: { now: currentMs },
    version: "0.0.0",
    base: processObservability((line) => lines.push(line)),
    fetchImpl: fetchImpl as typeof fetch,
  });
  cleanups.push(() => {
    watched.stop();
    opened.value.close();
    rmSync(database, { recursive: true, force: true });
  });
  return { watched, settings, lines };
}

/** Polls until every set sink has had its first attempt, or fails after five seconds. */
async function attempted(watched: HubObserver): Promise<HealthReport> {
  const deadline = currentMs() + 5_000;
  for (;;) {
    const report = watched.report();
    if (report.sinks.every((sink) => !sink.set || sink.lastAttemptAt !== null))
      return report;
    if (currentMs() > deadline)
      throw new Error("no sink attempt within 5 seconds");
    await new Promise((resume) => setTimeout(resume, 10));
  }
}

const collector = (
  endpoint = "http://127.0.0.1:4318",
): ObservabilitySettings => ({
  collector: {
    endpoint,
    headers: { authorization: "Bearer collector-secret" },
  },
  monitor: null,
  spendBaseline: {},
});

test("a collector set but unreachable turns health degraded and fails jig doctor hub", async () => {
  const { watched, settings, lines } = observer(collector(), refused);
  watched.start();
  const report = await attempted(watched);
  expect(report.sinks.find((sink) => sink.sink === "collector")).toMatchObject({
    set: true,
    lastCode: "unreachable",
    lastSuccessAt: null,
    class: "degraded",
  });
  expect(report.class).toBe("degraded");
  const checks = observeDoctorChecks(settings, currentMs());
  expect(checks.find((check) => check.id === "hub:collector")).toMatchObject({
    status: "fail",
  });
  expect(checks.find((check) => check.id === "hub:monitor")).toMatchObject({
    status: "skip",
  });
  expect(checks.find((check) => check.id === "hub:health")?.status).toBe(
    "warn",
  );
  // The local log says why, and never the collector's credential.
  const failed = lines.find((line) => line.includes('"hub.sink.failed"'));
  expect(failed).toContain('"reason":');
  expect(failed).toContain("the OTLP collector");
  expect(failed).not.toContain("collector-secret");
});

test("a collector that takes the export passes, with the OTLP bodies its headers carry", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const { watched, settings } = observer(collector(), async (url, init) => {
    sent.push({ url, init });
    return new Response("{}", { status: 200 });
  });
  watched.start();
  const report = await attempted(watched);
  expect(report.class).toBe("green");
  expect(sent.map((one) => one.url)).toContain("http://127.0.0.1:4318/v1/logs");
  const headers = new Headers(sent[0]?.init.headers);
  expect(headers.get("authorization")).toBe("Bearer collector-secret");
  expect(JSON.parse(String(sent[0]?.init.body))).toHaveProperty("resourceLogs");
  const checks = observeDoctorChecks(settings, currentMs());
  expect(checks.find((check) => check.id === "hub:collector")?.status).toBe(
    "pass",
  );
  // The collector's credential reaches no line the hub wrote.
  expect(JSON.stringify(readHealthRecord(settings.database))).not.toContain(
    "collector-secret",
  );
});

test("a monitor gets a heartbeat when the hub starts; jig doctor hub fails one never sent", async () => {
  const beats: string[] = [];
  const settings: ObservabilitySettings = {
    collector: null,
    monitor: { url: "http://127.0.0.1:9999/ping/abc" },
    spendBaseline: {},
  };
  const before = observer(settings, refused);
  expect(
    observeDoctorChecks(before.settings, currentMs()).find(
      (check) => check.id === "hub:monitor",
    ),
  ).toMatchObject({ status: "fail" });
  const { watched, settings: hub } = observer(settings, async (url, init) => {
    beats.push(`${init.method} ${url}`);
    return new Response("", { status: 200 });
  });
  watched.start();
  await attempted(watched);
  expect(beats).toEqual(["GET http://127.0.0.1:9999/ping/abc"]);
  expect(
    observeDoctorChecks(hub, currentMs()).find(
      (check) => check.id === "hub:monitor",
    )?.status,
  ).toBe("pass");
});

test("health is served to a host and on the feed listener, and written for the doctor", async () => {
  const { watched, settings } = observer(
    { collector: null, monitor: null, spendBaseline: {} },
    refused,
  );
  watched.start();
  const request = (method: string) => ({
    method,
    path: "/health",
    query: {},
    credential: null,
    signatureHeaders: {},
    body: new Uint8Array(),
    receivedAt: currentMs(),
  });
  const hosted = await watched.hostHealth(CONTEXT);
  expect(hosted.ok && JSON.parse(hosted.value.body).class).toBe("green");
  const fed = await watched.feedHealth(CONTEXT, request("GET"));
  expect(fed.ok && JSON.parse(fed.value.body)).toMatchObject({
    class: "green",
    sinks: expect.any(Array),
  });
  const posted = await watched.feedHealth(CONTEXT, request("POST"));
  expect(posted.ok && posted.value.status).toBe(405);
  expect(readRecord(settings.database)?.report.class).toBe("green");
  const checks = observeDoctorChecks(settings, currentMs());
  expect(checks.find((check) => check.id === "hub:health")?.status).toBe(
    "pass",
  );
  expect(checks.find((check) => check.id === "hub:sweep")?.status).toBe("skip");
  expect(checks.find((check) => check.id === "hub:subscriptions")?.status).toBe(
    "pass",
  );
});

test("a health record that cannot be read fails jig doctor hub with its reason, never as a hub that has not run", async () => {
  const { watched, settings } = observer(collector(), refused);
  expect(
    observeDoctorChecks(settings, currentMs()).find(
      (check) => check.id === "hub:health",
    )?.status,
  ).toBe("skip");
  writeFileSync(join(settings.database, "health.json"), "{not json");
  const checks = observeDoctorChecks(settings, currentMs());
  const found = (id: string) => {
    const one = checks.find((check) => check.id === id);
    return `${one?.status} ${one?.detail}`;
  };
  expect(found("hub:health")).toMatch(/^fail .*is not JSON/);
  expect(found("hub:collector")).toMatch(/^fail cannot tell: .*is not JSON/);
  expect(found("hub:monitor")).toMatch(/^skip /);
  expect(found("hub:sweep")).toMatch(/^warn cannot tell: /);
  for (const check of checks) expect(check.detail).not.toContain("has not run");
  watched.stop();
});

test("a health record the hub cannot write is said in its log, with the reason", () => {
  const { watched, settings, lines } = observer(
    { collector: null, monitor: null, spendBaseline: {} },
    refused,
  );
  mkdirSync(join(settings.database, "health.json"));
  watched.refresh();
  const unwritable = lines.find((line) =>
    line.includes('"hub.health.unwritable"'),
  );
  expect(unwritable).toContain('"code":"unavailable"');
  expect(unwritable).toContain("cannot write");
});
