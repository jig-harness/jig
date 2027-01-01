// A repair waits when rules newly protect a file it changed.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import { heldRepairCases } from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

heldRepairCases(() => suite);
