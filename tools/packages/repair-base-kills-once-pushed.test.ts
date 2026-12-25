// Scope: `repair-base-cases.ts` where a repair is killed after its push arrived,
// and one that is killed at every step.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  killedEveryStepCases,
  killedRepairCases,
  ONCE_PUSHED,
} from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

killedRepairCases(() => suite, ONCE_PUSHED);
killedEveryStepCases(() => suite);
