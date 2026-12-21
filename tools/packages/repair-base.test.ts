// Scope: publish repair rounds against an advancing base and preserve the
// push fence across restarts, in its own test file so CI shards it in parallel
// with repair-rounds.test.ts.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import { repairBaseCases } from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

repairBaseCases(() => suite);
