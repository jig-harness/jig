// Scope: a follow-up whose host stops before launch or is killed on the last
// try keeps its try once more and not for ever, on the Hub's SQLite store.
import { afterAll, beforeAll, test } from "bun:test";
import { followupKeptOf, isSkipped, SLOW } from "./followup-kept-cases.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);

const { stopEngines, killedOnLastTry, prelaunchStopAndDeadline } =
  followupKeptOf(() => suite);

afterAll(async () => {
  await stopEngines();
  suite?.stop();
}, SLOW);

test.skipIf(isSkipped)(
  "a follow-up whose host is killed on the last try gets it once more, and not for ever (SQLite)",
  () => killedOnLastTry("SQLite"),
  SLOW,
);

test.skipIf(isSkipped)(
  "a stop of the host before the launch, and a budget that comes back after the run's own deadline, cost no try",
  () => prelaunchStopAndDeadline(),
  SLOW,
);
