/**
 * Grading and reporting a study after its local packet has been removed by expiry.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
import type { Packet, PacketKey } from "./packet.ts";
import { KEY_FILE } from "./files.ts";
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

  test("refuses grading when an interrupted replacement leaves a newer key beside an older packet", () => {
    const written = settled(writeStudyPacket(sealedStudy, PACKET_TIME));
    const oldPacket = JSON.parse(readFileSync(written.path, "utf8")) as Packet;
    const oldAt = new Date(PACKET_TIME);
    utimesSync(written.path, oldAt, oldAt);

    // Simulate a replacement whose new key landed before packet.json was updated.
    const newerDigest = "f".repeat(64);
    const newerTime = PACKET_TIME + 3_600_000;
    const newerKey: PacketKey = {
      ...written.key,
      packet: newerDigest,
      created_at: isoFromMs(newerTime),
    };
    writeFileSync(
      join(sealedStudy.directory, KEY_FILE),
      `${JSON.stringify(newerKey, null, 2)}\n`,
    );
    const newerCopy: Packet = { ...oldPacket, digest: newerDigest };
    nowMs = newerTime + 60_000;

    expect(
      gradeStudy(
        sealedStudy,
        gradesForPacket(newerCopy, PACKET_TIME + 60_000, nowMs),
        studyHost(),
      ),
    ).toMatchObject({
      ok: false,
      failure: {
        code: "damaged",
        reason: expect.stringContaining("does not match"),
      },
    });
  });

  test("migrates an unstamped legacy key before rewriting its packet and keeps the cutoff across expiry", () => {
    const written = settled(writeStudyPacket(sealedStudy, PACKET_TIME));
    const packet = JSON.parse(readFileSync(written.path, "utf8")) as Packet;
    const legacyAt = PACKET_TIME - 3_600_000;
    const legacyDate = new Date(legacyAt);

    // Strip created_at to simulate a key written before timestamps were recorded.
    const { created_at: _drop, ...unstamped } = written.key;
    const keyPath = join(sealedStudy.directory, KEY_FILE);
    writeFileSync(keyPath, `${JSON.stringify(unstamped, null, 2)}\n`);
    // Make packet.json differ in formatting so store.writePacket rewrites it.
    writeFileSync(written.path, JSON.stringify(packet));
    utimesSync(keyPath, legacyDate, legacyDate);
    utimesSync(written.path, legacyDate, legacyDate);

    // Rewriting at a much later time must stamp the original legacy timestamp first.
    const rewriteAt = PACKET_TIME + 7_200_000;
    const rewritten = settled(writeStudyPacket(sealedStudy, rewriteAt));
    expect(rewritten.key.created_at).toBe(isoFromMs(legacyAt));

    // Grades begun after legacy creation and before the rewrite pass before expiry.
    nowMs = rewriteAt + 60_000;
    const startedBetween = legacyAt + 60_000;
    expect(
      gradeStudy(
        sealedStudy,
        gradesForPacket(packet, legacyAt - 60_000, nowMs),
        studyHost(),
      ),
    ).toMatchObject({
      ok: false,
      failure: {
        code: "invalid-grades",
        reason: expect.stringContaining("started before the packet"),
      },
    });
    expect(
      gradeStudy(
        sealedStudy,
        gradesForPacket(packet, startedBetween, nowMs),
        studyHost(),
      ),
    ).toEqual({
      ok: true,
      value: { study: sealedStudy.sealed.id, created: true },
    });

    // After expiry removes packet.json, the same cutoff still applies.
    settled(store.expire(rewriteAt + 120_000, 0));
    expect(existsSync(written.path)).toBe(false);
    expect(
      gradeStudy(
        sealedStudy,
        gradesForPacket(packet, startedBetween, nowMs),
        studyHost(),
      ),
    ).toEqual({
      ok: true,
      value: { study: sealedStudy.sealed.id, created: false },
    });
  });

  test("does not borrow an older mismatched packet mtime when migrating an unstamped legacy key", () => {
    const written = settled(writeStudyPacket(sealedStudy, PACKET_TIME));
    const packet = JSON.parse(readFileSync(written.path, "utf8")) as Packet;
    const oldPacketAt = new Date(PACKET_TIME - 7_200_000);
    const keyAt = PACKET_TIME - 3_600_000;
    const keyDate = new Date(keyAt);

    // Older mismatched packet on disk beside an unstamped key for the current digest.
    const { created_at: _drop, ...unstamped } = written.key;
    const keyPath = join(sealedStudy.directory, KEY_FILE);
    writeFileSync(keyPath, `${JSON.stringify(unstamped, null, 2)}\n`);
    writeFileSync(
      written.path,
      JSON.stringify({ ...packet, digest: "0".repeat(64) }),
    );
    utimesSync(written.path, oldPacketAt, oldPacketAt);
    utimesSync(keyPath, keyDate, keyDate);

    const rewritten = settled(
      writeStudyPacket(sealedStudy, PACKET_TIME + 3_600_000),
    );
    expect(rewritten.key.created_at).toBe(isoFromMs(keyAt));
  });
});
