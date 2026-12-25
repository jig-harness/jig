// Scope: `repair-base-cases.ts` where the host loses its token during a round,
// or is killed at every step of one.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import { killedEveryStepCases, lostTokenCase } from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

lostTokenCase(() => suite);
killedEveryStepCases(() => suite);
