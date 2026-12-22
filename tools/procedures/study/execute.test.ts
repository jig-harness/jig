/**
 * Erasing a study's responses from the attempts store: refused while cases
 * remain unfinished so a resumed run never loses its check report, and allowed
 * once the study has finished, been graded, or expired.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { ok } from "../../../plugin/shared/outcome.ts";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { sha256 } from "../canonical.ts";
import { currentAuthority } from "../grants.ts";
import { settled } from "../pilot/test-pilot.ts";
import {
  type Attempts,
  beginCheck,
  findAttempt,
  markSending,
  openAttempts,
  recordOutcome,
  reserveJudge,
  settleJudge,
} from "../spend.ts";
import { studyDirectory } from "../store/location.ts";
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
import { attemptsPath, eraseStudy } from "./execute.ts";
import { GRADES_FILE } from "./files.ts";
import type { StudyHost } from "./host.ts";
import { type Sealed, type SealedStudy, writeOwn } from "./seal.ts";

const MANIFEST = "a".repeat(64);
const TOKEN = "s-example";
const KEY = { study: TOKEN, instance: INSTANCE, case: "T" };
const USAGE = { inputTokens: 1_000, outputTokens: 100 };
const CHECKED = checkReport("T", [finding("A")]);
const JUDGED = judgeReport("T", [disposition("A")]);

let host: TestHost;
let attempts: Attempts;
let store: Store;
let sealedStudy: SealedStudy;

function studyHost(): StudyHost {
  return {
    env: { JIG_HOME: host.dir },
    grants: host.sources,
    examine: async () => {
      throw new Error("not used");
    },
    now: currentMs,
  };
}

const here = <T>(body: () => T): T => withLedgerPath(host.ledger, body);
const frozen = (report: Overrides) => {
  const text = JSON.stringify(report);
  return ok({ text, digest: sha256(text), redactions: 0 });
};
const authority = () => settled(currentAuthority(host.request, host.sources));

function recordCheck(): void {
  const { limits } = authority();
  const check = settled(beginCheck(attempts, KEY, MANIFEST, limits));
  settled(recordOutcome(attempts, check, frozen(CHECKED)));
}

function recordJudge(): void {
  here(() => {
    const { limits, route } = authority();
    const judge = settled(
      reserveJudge(attempts, KEY, MANIFEST, {
        repository: REPOSITORY,
        route,
        limits,
        worstMicros: 90_000,
      }),
    );
    markSending(attempts, judge);
    settleJudge(attempts, judge, USAGE);
    settled(recordOutcome(attempts, judge, frozen(JUDGED)));
  });
}

beforeEach(() => {
  host = testHost();
  attempts = settled(openAttempts(attemptsPath(studyHost())));
  store = openExample();
  const [instance] = study().instances as Overrides[];
  const cases = [studyCase("T", { instance: INSTANCE })];
  const { id } = put(
    store,
    study({
      sealedAt: isoFromMs(currentMs() - 1_000),
      instances: [
        { ...instance, instance: INSTANCE, definition: sha("other") },
      ],
      cases,
      exclusions: [],
    }),
  );
  const directory = studyDirectory(store.directory, id);
  mkdirSync(directory, { recursive: true });
  const record = store.facts(currentMs() + 1_000).studies[0]?.record;
  if (record === undefined) throw new Error("missing study record");
  const sealed = {
    id,
    token: TOKEN,
    runs: [
      {
        instance: INSTANCE,
        digest: "a".repeat(64),
        maximum_micros: 5_000_000,
        cases: [{ case: "T", manifest: MANIFEST, incomplete: null }],
      },
    ],
  } as unknown as Sealed;
  sealedStudy = { sealed, record, store, directory };
});

afterEach(() => {
  store.close();
  host.cleanup();
});

describe("eraseStudy", () => {
  test("refuses while a case still awaits its judge, leaving the check response intact", () => {
    recordCheck();
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toMatchObject({
      ok: false,
      failure: { code: "unfinished" },
    });
    // Re-open because eraseStudy closes or keeps attempts; the check's response must remain intact.
    const reopened = settled(openAttempts(attemptsPath(studyHost())));
    expect(findAttempt(reopened, KEY, "check")?.response).not.toBeNull();
  });

  test("erases once every scheduled case is finished", () => {
    recordCheck();
    recordJudge();
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toEqual({
      ok: true,
      value: { erased: 2, walTruncated: true },
    });
  });

  test("erases an unfinished study once it is graded", () => {
    recordCheck();
    settled(writeOwn(sealedStudy.directory, GRADES_FILE, { version: 1 }));
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toEqual({
      ok: true,
      value: { erased: 1, walTruncated: true },
    });
  });

  test("erases an unfinished study once its stored words have expired", () => {
    recordCheck();
    // Copy the check into the store first, then expire it.
    expect(eraseStudy(sealedStudy, studyHost())).toMatchObject({
      ok: false,
      failure: { code: "unfinished" },
    });
    settled(store.expire(currentMs() + 1_000, 0));
    const result = eraseStudy(sealedStudy, studyHost());
    expect(result).toEqual({
      ok: true,
      value: { erased: 1, walTruncated: true },
    });
  });
});
