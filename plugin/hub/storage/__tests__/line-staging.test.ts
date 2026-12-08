import { afterEach, expect, test } from "bun:test";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { readLineReport, writeReport } from "../../core/host-operations.ts";
import {
  LATEST_LINE_KEY,
  LINE_PART_KIND,
  LINE_STAGED_MS,
  LINE_STAGED_PARTS,
  type ReportRecord,
} from "../../core/host-wire.ts";
import { hostPartition } from "../../core/partitions.ts";
import { sha256 } from "../../core/sha256.ts";
import { TRIM_JOB } from "../../core/trimming.ts";
import { jobHandlers } from "../../process/jobs.ts";
import { type HubSqlite, openHubSqlite } from "../../process/sqlite.ts";
import { LineRefusals, lineStaging } from "../line-staging.ts";
import { createStorage } from "../storage.ts";

const REPO = "acme/widgets";
const INCARNATION = "current";
const partition = hostPartition("reporting-host");
const context = {
  unit: "line-staging",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};
const opened: HubSqlite[] = [];

afterEach(() => {
  for (const sqlite of opened.splice(0)) sqlite.close();
});

function hub() {
  const result = openHubSqlite(":memory:");
  if (!result.ok) throw new Error(result.failure.reason);
  const sqlite = result.value;
  opened.push(sqlite);
  const storage = createStorage(sqlite.db, sqlite);
  const ports = Object.assign(fakePorts(), { storage });
  const handler = jobHandlers(ports, sqlite).get(TRIM_JOB);
  if (!handler) throw new Error("the trim job is absent");
  const staged = sqlite.client.query<{ generation: number; parts: number }, []>(
    `SELECT generation, count(*) AS parts FROM hub_reports
      WHERE kind = 'line-part' AND key <> 'latest'
      GROUP BY generation ORDER BY generation`,
  );
  return {
    sqlite,
    ports,
    write: (records: ReportRecord[]) =>
      storage.run(context, partition, writeReport, {
        incarnation: INCARNATION,
        records,
        now: ports.clock.now(),
      }),
    read: () =>
      storage.run(context, partition, readLineReport, {
        incarnation: INCARNATION,
        repository: REPO,
      }),
    sweep: () => handler(context, { job: TRIM_JOB, dueAt: ports.clock.now() }),
    staged: () => staged.all(),
  };
}

/** `count` parts of `generation`, numbered from the generation's own revision. */
function parts(generation: number, count: number, chunk = "x"): ReportRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    repository: REPO,
    kind: LINE_PART_KIND,
    key: `${generation}:${index}`,
    generation,
    revision: generation + index,
    body: { chunk },
  }));
}

/** A line split into `count` parts of `generation`, then its manifest. */
function splitLine(generation: number, runId: string, count = 2) {
  const json = JSON.stringify({
    runId,
    needs: [],
    repo: {
      slug: REPO,
      path: "",
      stages: [],
      failedReads: [],
      notes: [],
    },
  });
  const size = Math.ceil(json.length / count);
  const chunks = Array.from({ length: count }, (_, index) =>
    json.slice(index * size, (index + 1) * size),
  );
  return [
    ...chunks.map((chunk, index) => ({
      ...(parts(generation, count)[index] as ReportRecord),
      body: { chunk },
    })),
    manifest(generation, count, sha256(json)),
  ];
}

function manifest(
  generation: number,
  count: number,
  digest: string,
): ReportRecord {
  return {
    repository: REPO,
    kind: LINE_PART_KIND,
    key: LATEST_LINE_KEY,
    generation,
    revision: generation + count,
    body: { count, digest },
  };
}

test("a part past the staging quota refuses its generation, and the line's staging stays bounded", async () => {
  const { write, read, staged } = hub();
  expect(await write(parts(1, 10))).toEqual({
    ok: true,
    value: { stale: false, acknowledgement: 10 },
  });
  // Ten more parts would stage twenty: the generation is refused whole and
  // none of its parts is kept, though the page is acknowledged.
  expect(await write(parts(11, 10))).toEqual({
    ok: true,
    value: {
      stale: false,
      acknowledgement: 20,
      refused: [{ repository: REPO, generation: 11, reason: "line-quota" }],
    },
  });
  expect(staged()).toEqual([{ generation: 1, parts: 10 }]);

  // A generation that fits beside the abandoned one is published, and its
  // manifest prunes the parts of every earlier generation.
  const fits = LINE_STAGED_PARTS - 10;
  expect(await write(splitLine(21, "fits", fits))).toEqual({
    ok: true,
    value: { stale: false, acknowledgement: 21 + fits },
  });
  expect(await read()).toMatchObject({ ok: true, value: { runId: "fits" } });
  expect(staged()).toEqual([{ generation: 21, parts: fits }]);
});

test("a refused generation no longer counts against the parts that follow it on its page", async () => {
  const { write, staged } = hub();
  expect(await write(parts(1, 10))).toMatchObject({ ok: true });
  expect(await write(parts(11, 6))).toMatchObject({ ok: true });
  const past = parts(11, 7).slice(6);
  expect(await write([...past, ...parts(18, 6)])).toEqual({
    ok: true,
    value: {
      stale: false,
      acknowledgement: 23,
      refused: [{ repository: REPO, generation: 11, reason: "line-quota" }],
    },
  });
  expect(staged()).toEqual([
    { generation: 1, parts: 10 },
    { generation: 18, parts: 6 },
  ]);
});

test("an expired staged generation is reclaimed when its line is next written", async () => {
  const { ports, write, read, staged } = hub();
  expect(await write(parts(1, LINE_STAGED_PARTS))).toMatchObject({
    ok: true,
    value: { stale: false },
  });
  const next = LINE_STAGED_PARTS + 1;
  expect(await write(splitLine(next, "refused"))).toEqual({
    ok: true,
    value: {
      stale: false,
      acknowledgement: next + 2,
      refused: [{ repository: REPO, generation: next, reason: "line-quota" }],
    },
  });
  expect(await read()).toEqual({ ok: true, value: null });

  ports.advance(LINE_STAGED_MS + 1);
  // The host stages the line again under a new generation; once the
  // abandoned generation has expired, the hub takes it.
  expect(await write(splitLine(next + 3, "retried"))).toEqual({
    ok: true,
    value: { stale: false, acknowledgement: next + 5 },
  });
  expect(await read()).toMatchObject({
    ok: true,
    value: { runId: "retried" },
  });
  expect(staged()).toEqual([{ generation: next + 3, parts: 2 }]);
});

test("a manifest whose staged parts expired is refused, and its generation discarded", async () => {
  const { ports, write, read, staged } = hub();
  expect(await write(splitLine(1, "published"))).toMatchObject({
    ok: true,
    value: { stale: false },
  });
  const [first, second, last] = splitLine(4, "late");
  expect(await write([first, second] as ReportRecord[])).toEqual({
    ok: true,
    value: { stale: false, acknowledgement: 5 },
  });
  ports.advance(LINE_STAGED_MS + 1);
  expect(await write([last] as ReportRecord[])).toEqual({
    ok: true,
    value: {
      stale: false,
      acknowledgement: 6,
      refused: [{ repository: REPO, generation: 4, reason: "incomplete-line" }],
    },
  });
  expect(await read()).toMatchObject({
    ok: true,
    value: { runId: "published" },
  });
  expect(staged()).toEqual([{ generation: 1, parts: 2 }]);
});

test("the trimming job reclaims expired staged parts and keeps the published generation's", async () => {
  const { ports, write, read, sweep, staged } = hub();
  expect(await write(splitLine(1, "published"))).toMatchObject({
    ok: true,
    value: { stale: false },
  });
  expect(await write(parts(4, 3))).toMatchObject({
    ok: true,
    value: { stale: false },
  });
  ports.advance(LINE_STAGED_MS);
  expect(await sweep()).toEqual({ ok: true, value: undefined });
  expect(staged()).toEqual([
    { generation: 1, parts: 2 },
    { generation: 4, parts: 3 },
  ]);

  ports.advance(1);
  expect(await sweep()).toEqual({ ok: true, value: undefined });
  expect(staged()).toEqual([{ generation: 1, parts: 2 }]);
  expect(await read()).toMatchObject({
    ok: true,
    value: { runId: "published" },
  });
});

test("staged bytes past the quota refuse the generation even under the part bound", async () => {
  const { sqlite, ports, write } = hub();
  expect(await write(parts(1, 1, "a".repeat(100)))).toMatchObject({
    ok: true,
    value: { stale: false },
  });
  const incoming = parts(2, 1, "b".repeat(100)).map((row) => ({
    ...row,
    body: JSON.stringify(row.body),
  }));
  const admitted = (bytes: number) => {
    const staging = lineStaging(
      sqlite.db,
      partition,
      INCARNATION,
      incoming,
      ports.clock.now(),
      { parts: LINE_STAGED_PARTS, bytes },
    );
    const refusals = new LineRefusals();
    staging.admit(1, refusals);
    return refusals.list();
  };
  expect(admitted(1_000)).toEqual([]);
  expect(admitted(150)).toEqual([
    { repository: REPO, generation: 2, reason: "line-quota" },
  ]);
});
