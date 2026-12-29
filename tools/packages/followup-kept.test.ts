// Scope: a follow-up keeps its finished result while evidence cannot be read
// because of request budget, slow gh, Hub silence, or concurrent waits, on the
// Hub's SQLite store.
import { afterAll, beforeAll, test } from "bun:test";
import { followupKeptOf, isSkipped, SLOW } from "./followup-kept-cases.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);

const { stopEngines, waitsBudget, waitsSlowAndSilent, waitsTwoConcurrent } =
  followupKeptOf(() => suite);

afterAll(async () => {
  await stopEngines();
  suite?.stop();
}, SLOW);

test.skipIf(isSkipped)(
  "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (SQLite)",
  () => waitsBudget("SQLite"),
  SLOW,
);

test.skipIf(isSkipped)(
  "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (SQLite)",
  () => waitsSlowAndSilent("SQLite"),
  SLOW,
);

test.skipIf(isSkipped)(
  "two results that wait on one host at the same time land once each (SQLite)",
  () => waitsTwoConcurrent("SQLite"),
  SLOW,
);
