// Scope: `repair-base-cases.ts` where a round ends before its agent starts.
import { afterAll, beforeAll } from "bun:test";
import { startSuite, type Suite } from "./harness/suite.ts";
import { lostTokenCase, refusedRoundCases } from "./repair-base-cases.ts";
import { isSkipped, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

lostTokenCase(() => suite);
refusedRoundCases(() => suite);
