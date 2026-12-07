import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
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

/** A root holding a copy of the hub's registries and one source file. */
function copy(source = 'emit({ name: "hub.webhook.admitted" });\n'): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-telemetry-"));
  temporary.push(dir);
  mkdirSync(join(dir, "plugin/hub"), { recursive: true });
  cpSync(
    join(root, "plugin/hub/telemetry"),
    join(dir, "plugin/hub/telemetry"),
    {
      recursive: true,
    },
  );
  writeFileSync(join(dir, "plugin/hub/emit.ts"), source);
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

test("an event the source emits that the schema does not declare fails", () => {
  expect(
    checkHubTelemetry(copy('emit({ name: "hub.undeclared.event" });\n')),
  ).toBe(1);
});

test("an event the source emits in single quotes that the schema does not declare fails", () => {
  expect(
    checkHubTelemetry(copy("emit({ name: 'hub.undeclared.event' });\n")),
  ).toBe(1);
});

test("an emission whose name a separately named constant carries fails", () => {
  expect(
    checkHubTelemetry(
      copy(
        'const name = "hub.webhook.ping";\nport.event(unit, { name, at: 1 });\n',
      ),
    ),
  ).toBe(1);
});

test("an emission without a static name property fails", () => {
  expect(
    checkHubTelemetry(copy("port.event(unit, { ...event, at: 1 });\n")),
  ).toBe(1);
});

test("an event a registered runtime family builds where its expression is bound to the closed set passes, an unbound template of the same shape fails, and one an unregistered template builds fails", () => {
  expect(
    checkHubTelemetry(
      copy(
        `import type { Outcomes } from "./core/webhooks.ts";\nfunction emit(outcome: Outcomes) {\n  port.event(unit, { name: \`hub.webhook.\${outcome}\`, at: 1 });\n}\n`,
      ),
    ),
  ).toBe(0);
  expect(
    checkHubTelemetry(
      copy(
        `const outcome = "undeclared";\nport.event(unit, { name: \`hub.webhook.\${outcome}\`, at: 1 });\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(`port.event(unit, { name: \`hub.undeclared.\${kind}\`, at: 1 });\n`),
    ),
  ).toBe(1);
});

test("a runtime family binds the closed set's own declaration, not a same-named type from another scope", () => {
  expect(
    checkHubTelemetry(
      copy(
        `import type { Outcomes } from "./core/webhooks.ts";\nfunction emit(outcome: Outcomes) {\n  port.event(unit, { name: \`hub.webhook.\${outcome}\`, at: 1 });\n}\n`,
      ),
    ),
  ).toBe(0);
  expect(
    checkHubTelemetry(
      copy(
        `type Outcomes = "undeclared";\nfunction emit(outcome: Outcomes) {\n  port.event(unit, { name: \`hub.webhook.\${outcome}\`, at: 1 });\n}\n`,
      ),
    ),
  ).toBe(1);
});

test("a webhook outcome the schema does not declare fails", () => {
  const dir = copy(
    `import type { Outcomes } from "./core/webhooks.ts";\nfunction emit(outcome: Outcomes) {\n  port.event(unit, { name: \`hub.webhook.\${outcome}\`, at: 1 });\n}\n`,
  );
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

test("an event a forwarded constant constructs with a call-valued name fails", () => {
  expect(
    checkHubTelemetry(
      copy(
        `const makeName = () => "hub.undeclared.event";\nconst event = { name: makeName(), at: 1, fields: {} };\nport.event(unit, event);\n`,
      ),
    ),
  ).toBe(1);
});

test("an emission whose event value a call builds fails", () => {
  expect(
    checkHubTelemetry(
      copy(`const event = makeEvent();\nport.event(unit, event);\n`),
    ),
  ).toBe(1);
});

test("a spread after the name property that may define name fails, and one that cannot passes", () => {
  expect(
    checkHubTelemetry(
      copy(
        `port.event(unit, { name: "hub.webhook.ping", ...event, at: 1 });\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `port.event(unit, { name: "hub.webhook.ping", at: 1, ...(code === undefined ? {} : { code }) });\n`,
      ),
    ),
  ).toBe(0);
});

test("an event a traced constant constructs is refused: a binding proves nothing about later writes", () => {
  expect(
    checkHubTelemetry(
      copy(
        `const event = { name: "hub.webhook.ping", at: 1, fields: {} };\nport.event(unit, event);\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `const event = { name: "hub.undeclared.event", at: 1, fields: {} };\nport.event(unit, event);\n`,
      ),
    ),
  ).toBe(1);
});

test("a computed key that statically names name overrides an earlier name, and one that may name it is refused", () => {
  expect(
    checkHubTelemetry(
      copy(
        `port.event(unit, { name: "hub.webhook.ping", ["name"]: "hub.undeclared", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `port.event(unit, { name: "hub.webhook.ping", at: 1, fields: {}, [key]: 1 });\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `port.event(unit, { name: "hub.webhook.ping", at: 1, fields: {}, ["at"]: 2 });\n`,
      ),
    ),
  ).toBe(0);
});

test("an event a constant constructs is refused, because a later write cannot be ruled out", () => {
  expect(
    checkHubTelemetry(
      copy(
        `const event = { name: "hub.webhook.ping", at: 1, fields: {} };\nport.event(unit, event);\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `const event = { name: "hub.webhook.ping", at: 1, fields: {} };\nevent.name = "hub.undeclared";\nport.event(unit, event);\n`,
      ),
    ),
  ).toBe(1);
});

test("a HubEvent-typed parameter forwards an event only when every caller in the file passes an inventoried one", () => {
  expect(
    checkHubTelemetry(
      copy(
        `function forward(event: HubEvent) {\n  port.event(unit, event);\n}\nforward({ name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(0);
  expect(
    checkHubTelemetry(
      copy(
        `function forward(event: HubEvent) {\n  port.event(unit, event);\n}\nforward(makeEvent());\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `export function forward(event: HubEvent) {\n  port.event(unit, event);\n}\nforward({ name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
});

test("an event emitted through a statically computed event member is inventoried", () => {
  expect(
    checkHubTelemetry(
      copy(
        `port["event"](unit, { name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(0);
  expect(
    checkHubTelemetry(
      copy(
        `const event = { name: "hub.webhook.ping", at: 1, fields: {} };\nevent.name = "hub.undeclared";\nport["event"](unit, event);\n`,
      ),
    ),
  ).toBe(1);
});

test("a computed member this check cannot resolve, called with an event value, fails", () => {
  expect(
    checkHubTelemetry(
      copy(
        `port[key](unit, { name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
});

test("a forwarding body that can change or replace the event it was handed fails", () => {
  const members = `metric: () => {}, span: () => {}, defect: () => {}`;
  expect(
    checkHubTelemetry(
      copy(
        `const sink = {\n  event: (context, event) => {\n    event.name = "hub.undeclared";\n    return port.event(context, event);\n  },\n  ${members},\n};\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `const sink = {\n  event: (context, event) => {\n    log(event);\n    return port.event(context, event);\n  },\n  ${members},\n};\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `function keep(unit: string, event: HubEvent) {\n  return event.name;\n}\nconst sink = {\n  event: (context, event) => {\n    keep(context.unit, event);\n    return port.event(context, event);\n  },\n  ${members},\n};\n`,
      ),
    ),
  ).toBe(0);
});

test("an event construction whose name a template builds is refused whatever its literal prefix", () => {
  expect(
    checkHubTelemetry(
      copy(
        `const prefix = "hub";\nport.event(unit, { name: \`\${prefix}.undeclared\`, at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `const prefix = "other";\nconst events = [{ name: \`\${prefix}.thing\`, at: 1, fields: {} }];\n`,
      ),
    ),
  ).toBe(1);
});

test("a forwarding hop that mutates the event it forwards is refused, even when its own callers pass an inventoried literal", () => {
  expect(
    checkHubTelemetry(
      copy(
        `function forward(event: HubEvent) {\n  port.event(unit, event);\n}\nfunction outer(event: HubEvent) {\n  event.name = "hub.webhook.admitted";\n  forward(event);\n}\nouter({ name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
  expect(
    checkHubTelemetry(
      copy(
        `function forward(event: HubEvent) {\n  port.event(unit, event);\n}\nfunction outer(event: HubEvent) {\n  Object.assign(event, { name: "hub.webhook.admitted" });\n  forward(event);\n}\nouter({ name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
});

test("a forwarding body that writes the event through a destructuring assignment fails", () => {
  expect(
    checkHubTelemetry(
      copy(
        `function forward(event: HubEvent) {\n  ({ name: event.name } = { name: "hub.webhook.admitted" });\n  port.event(unit, event);\n}\nforward({ name: "hub.webhook.ping", at: 1, fields: {} });\n`,
      ),
    ),
  ).toBe(1);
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
