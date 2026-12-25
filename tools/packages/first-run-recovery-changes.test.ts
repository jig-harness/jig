// Scope: `first-run-recovery-cases.ts` where somebody changed something meanwhile.
import { afterAll, beforeAll } from "bun:test";
import { CHANGED, recoveryCases } from "./first-run-recovery-cases.ts";
import { isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

recoveryCases(() => suite, CHANGED);
