// Scope: `repair-base-cases.ts` where a repair is killed before its push arrived.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import { killedRepairCases, UNTIL_PUSHED } from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

killedRepairCases(() => suite, UNTIL_PUSHED);
