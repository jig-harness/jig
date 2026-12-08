/**
 * The hub's observability settings: off when absent, a collector, a
 * monitor and a spend baseline read when set, and an address the governed
 * transport would not send to, a credential in the collector's address,
 * an unknown key or a malformed value refused without repeating the
 * address. The hub's cadence registry agrees with the cadences `health`
 * judges its jobs by.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { parseRegistry } from "../../../../modules/M11-process-observability/reference/heartbeat/classify-heartbeat.ts";
import { load } from "../../../shared/yaml.ts";
import { readFileSync } from "node:fs";
import { HUB_JOB_CADENCES } from "../job-runs.ts";
import { JOB_NAMES } from "../jobs.ts";
import { NO_OBSERVABILITY } from "../settings-observability.ts";
import { parseHubSettings } from "../settings.ts";

const ENV = { HOME: "/home/jig-hub" };
const parse = (text: string) =>
  parseHubSettings(text, "/home/jig-hub/.jig/hub/settings.yaml", ENV);

test("observability is off when the settings name none", () => {
  const read = parse("user: jig-hub\n");
  expect(read.ok && read.value.observability).toEqual(NO_OBSERVABILITY);
});

test("a collector, a monitor and a spend baseline are read", () => {
  const read = parse(`observability:
  collector:
    endpoint: https://otel.example.com/
    headers: { authorization: "Bearer abc" }
  monitor:
    url: https://heartbeat.example.com/ping/abc
  spend_baseline:
    Owner/Name: 2400
`);
  expect(read.ok && read.value.observability).toEqual({
    collector: {
      endpoint: "https://otel.example.com",
      headers: { authorization: "Bearer abc" },
    },
    monitor: { url: "https://heartbeat.example.com/ping/abc" },
    spendBaseline: { "owner/name": 2400 },
  });
  const local = parse(
    "observability:\n  collector: { endpoint: http://127.0.0.1:4318 }\n",
  );
  expect(local.ok && local.value.observability?.collector?.endpoint).toBe(
    "http://127.0.0.1:4318",
  );
});

test("an address the transport would not send to, or a credential in the collector's address, is refused", () => {
  for (const [text, says] of [
    [
      "observability:\n  collector: { endpoint: http://otel.example.com }\n",
      "not an address the hub sends to",
    ],
    [
      "observability:\n  collector: { endpoint: https://10.0.0.5:4318 }\n",
      "not an address the hub sends to",
    ],
    [
      "observability:\n  collector: { endpoint: https://user:secret-pass@otel.example.com }\n",
      "carries no credentials",
    ],
    [
      "observability:\n  monitor: { url: ftp://example.com/ping }\n",
      "not an address the hub sends to",
    ],
    [
      "observability:\n  collector: { endpoint: https://otel.example.com, token: x }\n",
      "has no setting token",
    ],
    ["observability:\n  tracing: true\n", "has no setting tracing"],
    [
      "observability:\n  spend_baseline: { owner/name: -1 }\n",
      "positive number",
    ],
    [
      'observability:\n  collector: { endpoint: https://otel.example.com, headers: { "bad name": x } }\n',
      "one-line text value",
    ],
  ] as const) {
    const read = parse(text);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.failure.reason).toContain(says);
      expect(read.failure.reason).not.toContain("secret-pass");
    }
  }
});

test("the cadence registry declares every job the hub runs, at the cadence health judges it by", () => {
  const path = join(
    import.meta.dir,
    "..",
    "..",
    "telemetry",
    "scheduled-jobs.yaml",
  );
  const declared = parseRegistry(load(readFileSync(path, "utf8")), path);
  expect(declared.map((job) => job.id).sort()).toEqual([...JOB_NAMES].sort());
  expect(
    declared.map(({ id, cadenceMs, graceMs, maxRunMs, redAfter }) => ({
      id,
      cadenceMs,
      graceMs,
      maxRunMs,
      redAfter,
    })),
  ).toEqual(
    [...HUB_JOB_CADENCES].sort(
      (a, b) =>
        declared.findIndex((job) => job.id === a.id) -
        declared.findIndex((job) => job.id === b.id),
    ),
  );
});
