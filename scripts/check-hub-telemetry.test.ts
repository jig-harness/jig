import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHubTelemetry } from "./check-hub-telemetry.ts";

const root = join(import.meta.dir, "..");
const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

/** A root holding a copy of the hub's registries. */
function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-telemetry-"));
  temporary.push(dir);
  cpSync(
    join(root, "plugin/hub/telemetry"),
    join(dir, "plugin/hub/telemetry"),
    { recursive: true },
  );
  return dir;
}

const registry = (dir: string, name: string) =>
  join(dir, "plugin/hub/telemetry", name);

test("the hub's registries pass", () => {
  expect(checkHubTelemetry(root)).toBe(0);
  expect(checkHubTelemetry(copy())).toBe(0);
});

test("a metric with no source fails", () => {
  const dir = copy();
  const path = registry(dir, "metrics-registry.yaml");
  writeFileSync(
    path,
    `${readFileSync(path, "utf8")}  - id: hub_dark\n    description: wired to nothing\n    source: TODO\n`,
  );
  expect(checkHubTelemetry(dir)).toBe(1);
});

test("an event name the schema does not declare fails", () => {
  const dir = copy();
  const path = registry(dir, "event-schema.yaml");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      "  - type: hub.webhook.ping\n    required: [source, outcome]\n",
      "",
    ),
  );
  expect(checkHubTelemetry(dir)).toBe(1);
});

test("a declared event the typed set lacks fails", () => {
  const dir = copy();
  const path = registry(dir, "event-schema.yaml");
  writeFileSync(
    path,
    `${readFileSync(path, "utf8")}  - type: hub.undeclared.event\n    required: []\n`,
  );
  expect(checkHubTelemetry(dir)).toBe(1);
});

test("a job the hub runs that the cadence registry does not declare fails, and a registry that does not read cannot be checked", () => {
  const dir = copy();
  const path = registry(dir, "scheduled-jobs.yaml");
  const text = readFileSync(path, "utf8");
  writeFileSync(path, text.replace(/ {2}- id: backup\n(?: {4}.*\n)+/, ""));
  expect(checkHubTelemetry(dir)).toBe(1);
  writeFileSync(path, "jobs: []\n");
  expect(checkHubTelemetry(dir)).toBe(2);
});

test("a typed name declared outside the event_types block fails", () => {
  const dir = copy();
  const path = registry(dir, "event-schema.yaml");
  const text = readFileSync(path, "utf8");
  const entry = "  - type: hub.health.unwritable\n    required: [";
  const at = text.indexOf(entry);
  expect(at).toBeGreaterThan(-1);
  const end = text.indexOf("\n", text.indexOf("\n", at) + 1) + 1;
  const moved = text.slice(at, end);
  writeFileSync(
    path,
    `${text.slice(0, at)}${text.slice(end)}elsewhere:\n${moved}`,
  );
  expect(checkHubTelemetry(dir)).toBe(1);
});
