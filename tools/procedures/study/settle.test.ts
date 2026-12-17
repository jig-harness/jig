/**
 * Copying a run's attempts into the findings store: once, however often it is
 * done, with a charge that became known later and an answer that is still
 * being read.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ok } from "../../../plugin/shared/outcome.ts";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";
import {
  encodeIdentity,
  ownIdentity,
} from "../../../plugin/shared/liveness.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { sha256 } from "../canonical.ts";
import { currentAuthority } from "../grants.ts";
import { settled } from "../pilot/test-pilot.ts";
import {
  type Attempts,
  beginCheck,
  eraseResponses,
  findAttempt,
  markSending,
  openAttempts,
  reconcile,
  recordOutcome,
  releaseAttempt,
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
import { hasExpiredWords } from "./pairs.ts";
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

const authority = () => settled(currentAuthority(host.request, host.sources));

/** The judge's request, reserved and not sent. */
function reserved(): string {
  const { limits, route } = authority();
  const charge = {
    repository: REPOSITORY,
    route,
    limits,
    worstMicros: 90_000,
  };
  return settled(reserveJudge(attempts, KEY, MANIFEST, charge));
}

/** A check that reported, and the judge's request up to where its charge is settled. */
function asked(usage: typeof USAGE | null, report = CHECKED): string {
  return here(() => {
    const { limits } = authority();
    const check = settled(beginCheck(attempts, KEY, MANIFEST, limits));
    settled(recordOutcome(attempts, check, frozen(report)));
    const judge = reserved();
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

  test("leave no trace of a request that was given back before it left, so the one made later is the first", () => {
    const judge = here(reserved);
    copied();
    copied(true);
    expect(facts().reservations).toEqual([]);
    expect(here(() => releaseAttempt(attempts, judge, "denied"))).toBe(true);
    copied();
    settled(recordOutcome(attempts, asked(USAGE), frozen(JUDGED)));
    copied();
    expect(judges()).toMatchObject([{ outcome: "complete" }]);
  });

  test("of another process wait for its answer while it lives, whoever else is done", () => {
    asked(USAGE);
    // No start time, so only whether the process is there can be told.
    const own = { ...ownIdentity(), start: "" };
    const owned = (pid: number) =>
      attempts.db.run("UPDATE attempt SET owner = ?", [
        encodeIdentity({ ...own, pid }),
      ]);
    owned(process.ppid);
    copied(true);
    const alive = judges();
    owned(2 ** 22 + 1);
    copied();
    expect([alive, judges()]).toMatchObject([[], [{ outcome: "incomplete" }]]);
  });

  test("cost their own pair alone when the store calls a report unsafe", () => {
    const said = `token=${"ghp_"}${"a1B2".repeat(9)}`;
    const unsafe = judgeReport(
      "T",
      [disposition("A")],
      [finding("C", { cause: "other", claim: said })],
    );
    settled(recordOutcome(attempts, asked(USAGE), frozen(unsafe)));
    copied();
    copied();
    expect(judges()).toMatchObject([
      {
        outcome: "incomplete",
        reason: "the store refused its words as unsafe",
        chargeMicroUsd: 6_000,
      },
    ]);
  });

  test("settle a judge whose check's report the store calls unsafe, with its charge", () => {
    const said = `token=${"ghp_"}${"a1B2".repeat(9)}`;
    const unsafe = checkReport("T", [finding("A", { claim: said })]);
    const judge = asked(USAGE, unsafe);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
    copied();
    copied();
    expect(facts().settlements).toMatchObject([
      { arm: "check", outcome: "incomplete" },
      { arm: "judge", outcome: "incomplete", chargeMicroUsd: 6_000 },
    ]);
  });

  test("have expired words once the store cleared them, in a report nobody was asked about too", () => {
    asked(USAGE);
    copied();
    const { id } = sealed;
    expect(judges()).toEqual([]);
    expect(hasExpiredWords(facts(), id)).toBe(false);
    settled(store.expire(currentMs() + 1_000, 0));
    expect(hasExpiredWords(facts(), id)).toBe(true);
  });

  test("that were erased after they were settled are taken from the store, not settled again", () => {
    const judge = asked(USAGE);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
    copied();
    const before = facts();
    expect(eraseResponses(attempts, TOKEN)).toEqual({
      ok: true,
      value: { erased: 2, walTruncated: true },
    });
    expect(findAttempt(attempts, KEY, "check")).toMatchObject({
      state: "settled",
      response: null,
      responseDigest: sha256(JSON.stringify(CHECKED)),
    });
    copied();
    expect(facts()).toMatchObject({
      revision: before.revision,
      settlements: before.settlements,
      reservations: before.reservations,
    });
  });

  test("that were erased before they were settled are refused, so none is lost", () => {
    const judge = asked(USAGE);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
    expect(eraseResponses(attempts, TOKEN)).toEqual({
      ok: true,
      value: { erased: 2, walTruncated: true },
    });
    expect(copyAttempts({ store, sealed }, attempts, false)).toMatchObject({
      ok: false,
      failure: { code: "unrecorded" },
    });
    expect(judges()).toEqual([]);
  });

  test("of a run that is over are settled without the answer nobody stored", () => {
    asked(USAGE);
    copied(true);
    expect(judges()).toMatchObject([
      { outcome: "incomplete", chargeMicroUsd: 6_000 },
    ]);
  });
});
