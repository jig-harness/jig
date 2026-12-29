// Scope: a follow-up whose host is killed on the last try gets it once more and
// not for ever, on the Hub's PostgreSQL store.
import { afterAll, beforeAll, test } from "bun:test";
import { followupKeptOf, isSkipped, SLOW } from "./followup-kept-cases.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);

const { stopEngines, killedOnLastTry } = followupKeptOf(() => suite);

afterAll(async () => {
  await stopEngines();
  suite?.stop();
}, SLOW);

test.skipIf(isSkipped)(
  "a follow-up whose host is killed on the last try gets it once more, and not for ever (PostgreSQL)",
  () => killedOnLastTry("PostgreSQL"),
  SLOW,
);
