/**
 * Grading and reporting a study after its local packet has been removed by expiry.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import { settled } from "../pilot/test-pilot.ts";
import { studyDirectory } from "../store/location.ts";
import {
  checkReport,
  disposition,
  finding,
  judgeReport,
  judgeSettlement,
  openExample,
  put,
  REPOSITORY,
  settle,
  settlement,
  study,
  studyCase,
} from "../store/test-data.ts";
import type { Store } from "../store/store.ts";
import { type TestHost, testHost } from "../test-host.ts";
import { gradeStudy, reportStudy } from "./conclude.ts";
import { writeStudyPacket } from "./execute.ts";
import type { StudyHost } from "./host.ts";
import type { Packet } from "./packet.ts";
import type { Sealed, SealedStudy } from "./seal.ts";
import { privateCopy } from "./test-study.ts";

const INSTANCE = "machine-defaults";
const GRADER = "Example Grader";
const PACKET_TIME = parseMs("2026-12-16T02:00:00.000Z");

let host: TestHost;
let store: Store;
let sealedStudy: SealedStudy;
let nowMs: number;

function studyHost(): StudyHost {
  return {
    env: { JIG_HOME: host.dir },
    grants: host.sources,
    examine: async () => {
      throw new Error("not used");
    },
    now: () => nowMs,
  };
}

beforeEach(() => {
  host = testHost();
  store = openExample();
  nowMs = PACKET_TIME;
  const cases = [studyCase("D")];
  const { id } = put(store, study({ cases }));
  const found = checkReport("D", [finding("A")]);
  settle(
    store,
    settlement(id, "check", found, { case: "D", chargeMicroUsd: 0 }),
  );
  settle(
    store,
    judgeSettlement(id, found, judgeReport("D", [disposition("A")]), {
      case: "D",
    }),
  );
  const directory = studyDirectory(store.directory, id);
  mkdirSync(directory, { recursive: true });
  const record = store.facts(nowMs).studies[0]?.record;
  if (record === undefined) throw new Error("missing study record");
  const sealed = {
    version: 1,
    id,
    repository: REPOSITORY,
    sealed_at: "2026-12-16T00:00:00.000Z",
    file: privateCopy(),
    token: "s-example",
    runs: [
      {
        instance: INSTANCE,
        digest: "a".repeat(64),
        maximum_micros: 5_000_000,
        cases: [{ case: "D", manifest: cases[0]?.snapshot, incomplete: null }],
      },
    ],
    plan: {
      departures: [],
      study: {
        seed: "pilot-v1",
        sample: 30,
        range: { end: "e".repeat(40), base: "b".repeat(40), count: 500 },
        criteria: {
          minimum_pairs: 1,
          most_introduced_alarms: 1,
          least_additions: 2,
        },
        model_knowledge_ends: "2026-12-10",
        grader: GRADER,
      },
      selections: [
        {
          instance: INSTANCE,
          counts: { changes: 1, excluded: 0, eligible: 1, ordinary: 1 },
          cases: [],
          exclusions: [],
          unmatched: [],
        },
      ],
    },
  } as unknown as Sealed;
  sealedStudy = { sealed, record, store, directory };
});

afterEach(() => {
  store.close();
  host.cleanup();
});

function gradesForPacket(
  packet: Packet,
  startedMs: number,
  finishedMs: number,
) {
  const grade = ({ item }: { item: string }) => ({
    item,
    verdict: "confirmed" as const,
    evidence: ["the two commits"],
  });
  return {
    version: 1,
    packet: packet.digest,
    grader: GRADER,
    produced_neither_report: true,
    started_at: isoFromMs(startedMs),
    finished_at: isoFromMs(finishedMs),
    minutes: Math.max(0, Math.ceil((finishedMs - startedMs) / 60_000)),
    observations: packet.observations.map(grade),
    recommendations: packet.recommendations.map(grade),
  };
}

describe("grading a saved copy of a packet after expiry", () => {
  test("accepts valid grades even after expire removes the local packet.json", () => {
    const written = settled(writeStudyPacket(sealedStudy, PACKET_TIME));
    const savedCopy = JSON.parse(readFileSync(written.path, "utf8")) as Packet;
    expect(existsSync(written.path)).toBe(true);

    // Expire clears the store's texts and deletes studies/<id>/packet.json, leaving key.json.
    settled(store.expire(PACKET_TIME + 60_000, 0));
    expect(existsSync(written.path)).toBe(false);

    // Grades started before the packet was created are still refused.
    nowMs = PACKET_TIME + 120_000;
    expect(
      gradeStudy(
        sealedStudy,
        gradesForPacket(savedCopy, PACKET_TIME - 60_000, nowMs),
        studyHost(),
      ),
    ).toMatchObject({
      ok: false,
      failure: {
        code: "invalid-grades",
        reason: expect.stringContaining("started before the packet"),
      },
    });

    // Valid grades started after the packet was created are accepted.
    const graded = gradeStudy(
      sealedStudy,
      gradesForPacket(savedCopy, PACKET_TIME + 10_000, nowMs),
      studyHost(),
    );
    expect(graded).toEqual({
      ok: true,
      value: { study: sealedStudy.sealed.id, created: true },
    });

    // Reporting afterwards shows the study as graded.
    const reported = settled(reportStudy(sealedStudy, studyHost()));
    expect(reported.model.grading.state).toBe("graded");
  });

  test("preserves the packet creation time when writeStudyPacket is called again for unchanged pairs", () => {
    const first = settled(writeStudyPacket(sealedStudy, PACKET_TIME));
    const second = settled(
      writeStudyPacket(sealedStudy, PACKET_TIME + 3_600_000),
    );
    expect(second.key.packet).toBe(first.key.packet);
    expect(existsSync(join(sealedStudy.directory, "key.json"))).toBe(true);

    settled(store.expire(PACKET_TIME + 7_200_000, 0));
    const savedCopy = JSON.parse(
      JSON.stringify({
        digest: first.key.packet,
        observations: first.key.observations,
        recommendations: first.key.recommendations,
      }),
    ) as Packet;

    // Grading started after the first write (and before the second call) is still valid.
    nowMs = PACKET_TIME + 7_300_000;
    expect(
      gradeStudy(
        sealedStudy,
        gradesForPacket(savedCopy, PACKET_TIME + 60_000, nowMs),
        studyHost(),
      ),
    ).toEqual({
      ok: true,
      value: { study: sealedStudy.sealed.id, created: true },
    });
  });
});
