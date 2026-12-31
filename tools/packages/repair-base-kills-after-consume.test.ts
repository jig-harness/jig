// A repair is killed after consuming its reservation and before its push arrives.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import { killedRepairCases, AFTER_CONSUME } from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

killedRepairCases(() => suite, AFTER_CONSUME);
