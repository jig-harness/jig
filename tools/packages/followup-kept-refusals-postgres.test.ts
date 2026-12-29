// Scope: a follow-up refuses its finished result when evidence changed while
// unread, during the look, or while the Hub was silent, on the Hub's PostgreSQL
// store.
import { afterAll, beforeAll, test } from "bun:test";
import { followupKeptOf, isSkipped, SLOW } from "./followup-kept-cases.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);

const { stopEngines, refusedWhenChanged } = followupKeptOf(() => suite);

afterAll(async () => {
  await stopEngines();
  suite?.stop();
}, SLOW);

test.skipIf(isSkipped)(
  "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (PostgreSQL)",
  () => refusedWhenChanged("PostgreSQL"),
  SLOW,
);
