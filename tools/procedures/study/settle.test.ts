/**
 * Copying a run's attempts into the findings store: once, however often it is
 * done, with a charge that became known later and an answer that is still
 * being read.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ok } from "../../../plugin/shared/outcome.ts";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { sha256 } from "../canonical.ts";
import { currentAuthority } from "../grants.ts";
import { settled } from "../pilot/test-pilot.ts";
import {
  type Attempts,
  beginCheck,
  markSending,
  openAttempts,
  reconcile,
  recordOutcome,
  reserveJudge,
  settleJudge,
} from "../spend.ts";
import {
  checkReport,
  disposition,
  finding,
  judgeReport,
  openExample,
  type Overrides,
  put,
  sha,
  study,
  studyCase,
} from "../store/test-data.ts";
import type { Store } from "../store/store.ts";
import { INSTANCE, REPOSITORY, type TestHost, testHost } from "../test-host.ts";
import type { Sealed } from "./seal.ts";
import { copyAttempts } from "./settle.ts";

const MANIFEST = "a".repeat(64);
const TOKEN = "s-example";
const KEY = { study: TOKEN, instance: INSTANCE, case: "T" };
const USAGE = { inputTokens: 1_000, outputTokens: 100 };
const CHECKED = checkReport("T", [finding("A")]);
const JUDGED = judgeReport("T", [disposition("A")]);

let host: TestHost;
let attempts: Attempts;
let store: Store;
let sealed: Sealed;

beforeEach(() => {
  host = testHost();
  attempts = settled(openAttempts(host.store));
  store = openExample();
  const [instance] = study().instances as Overrides[];
  const { id } = put(
    store,
    study({
      sealedAt: isoFromMs(currentMs() - 1_000),
      instances: [
        { ...instance, instance: INSTANCE, definition: sha("other") },
      ],
      cases: [studyCase("T", { instance: INSTANCE })],
      exclusions: [],
    }),
  );
  sealed = {
    id,
    token: TOKEN,
    runs: [{ instance: INSTANCE, cases: [{ case: "T" }] }],
  } as unknown as Sealed;
});
afterEach(() => host.cleanup());

const here = <T>(body: () => T): T => withLedgerPath(host.ledger, body);
const frozen = (report: Overrides) => {
  const text = JSON.stringify(report);
  return ok({ text, digest: sha256(text), redactions: 0 });
};

/** A check that reported, and the judge's request up to where its charge is settled. */
function asked(usage: typeof USAGE | null): string {
  const { limits, route } = settled(
    currentAuthority(host.request, host.sources),
  );
  return here(() => {
    const check = settled(beginCheck(attempts, KEY, MANIFEST, limits));
    settled(recordOutcome(attempts, check, frozen(CHECKED)));
    const charge = {
      repository: REPOSITORY,
      route,
      limits,
      worstMicros: 90_000,
    };
    const judge = settled(reserveJudge(attempts, KEY, MANIFEST, charge));
    markSending(attempts, judge);
    settleJudge(attempts, judge, usage);
    return judge;
  });
}

const copied = (over = false) =>
  settled(copyAttempts({ store, sealed }, attempts, over));
const facts = () => store.facts(currentMs() + 1_000);
const judges = () => facts().settlements.filter(({ arm }) => arm === "judge");

describe("the attempts of a run", () => {
  test("are copied once, the judge's tied to the report it was given", () => {
    const judge = asked(USAGE);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
    copied();
    const { reservations, settlements, revision } = facts();
    expect(reservations).toHaveLength(2);
    const [check] = settlements.filter(({ arm }) => arm === "check");
    expect(check).toMatchObject({ outcome: "complete", chargeMicroUsd: 0 });
    expect(judges()).toMatchObject([
      {
        outcome: "complete",
        chargeMicroUsd: 6_000,
        checkReportDigest: check?.reportDigest as string,
      },
    ]);
    copied();
    expect(facts()).toMatchObject({ revision, reservations, settlements });
  });

  test("keep their first settlement when a charge becomes known later", () => {
    const judge = asked(null);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
    copied();
    expect(judges()).toMatchObject([{ chargeMicroUsd: null }]);
    expect(here(() => reconcile(attempts, judge, USAGE))).toBe(true);
    copied();
    copied();
    expect(judges()).toMatchObject([{ chargeMicroUsd: null }]);
    expect(facts().reconciliations).toMatchObject([
      { case: "T", arm: "judge", chargeMicroUsd: 6_000 },
    ]);
  });

  test("are not settled for good while an answer is being read", () => {
    const judge = asked(USAGE);
    copied();
    expect(judges()).toEqual([]);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
    copied();
    expect(judges()).toMatchObject([{ outcome: "complete" }]);
  });

  test("of a run that is over are settled without the answer nobody stored", () => {
    asked(USAGE);
    copied(true);
    expect(judges()).toMatchObject([
      { outcome: "incomplete", chargeMicroUsd: 6_000 },
    ]);
  });
});
