import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { bindingPlan } from "../../packages/protocol/scripts/contract/bindings.ts";
import {
  DOCUMENTS,
  registry,
} from "../../packages/protocol/src/contract/index.ts";
import { foreignStrings, verifyHubBindings } from "./verify-hub-bindings.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const { bindings } = bindingPlan(DOCUMENTS, registry);

test("the browser's foreign strings are the host listener's paths and kinds", () => {
  const foreign = foreignStrings(bindings, ["browser"]);
  expect(foreign).toContain('"/v1/work/claim"');
  expect(foreign).toContain('"work.claim"');
  expect(foreign).toContain('"duty.offered"');
  expect(foreign).not.toContain('"/feed/hello"');
  expect(foreign).not.toContain('"viewer.hello"');
});

test("every binding round-trips between installed programs and refuses other audiences", async () => {
  const report = await verifyHubBindings(ROOT);
  expect(report.failures).toEqual([]);
  expect(report.counts.bindings).toBe(7);
  expect(report.counts.requests).toBeGreaterThan(0);
  expect(report.counts.replies).toBeGreaterThan(report.counts.requests);
  expect(report.counts.deliveries).toBeGreaterThan(0);
  expect(report.counts.refusals).toBeGreaterThan(0);
}, 120_000);
