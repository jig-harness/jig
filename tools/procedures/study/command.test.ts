/**
 * The study command from end to end: processes of their own under a throwaway
 * Jig home, this host's own sandbox, and a judge behind a loopback provider.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { grantPilot } from "../pilot/test-pilot.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { digestOf } from "../canonical.ts";
import { stored } from "../store/facts.ts";
import { storeSlug } from "../store/location.ts";
import { findingId } from "../store/identity.ts";
import { REPOSITORY } from "../test-host.ts";
import { type Provider, provider } from "../test-judge.ts";
import type { Grades } from "./grades.ts";
import type { StudyReport } from "./model.ts";
import type { Packet } from "./packet.ts";
import type { Sealed } from "./seal.ts";
import {
  documented,
  GRADER,
  judging,
  type Prints,
  REFERENCE,
  start,
  type StudyBed,
  studyBed,
} from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command");

let server: Provider;
let bed: StudyBed;

beforeAll(async () => {
  server = provider();
  bed = await studyBed(server.url);
});
afterAll(async () => {
  bed.host.cleanup();
  await server.stop();
});

const replay = (...args: string[]) => start(bed.host, "replay.ts", args).said;

/** What one command printed, once it is done. */
async function done<C extends keyof Prints>(
  command: C,
  ...args: string[]
): Promise<Prints[C]> {
  const said = await replay(command, ...args);
  expectSpawnExit(said, 0, command);
  expect(said.stderr).toBe("");
  return said.out as Prints[C];
}

const read = <T>(path: string): T => stored<T>(readFileSync(path, "utf8"));

/** How many attempts of any study this host has recorded. */
function attemptsMade(): number {
  const db = new Database(join(bed.host.dir, "procedures", "attempts.sqlite"), {
    readonly: true,
  });
  try {
    return db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM attempt")
      .get()?.n as number;
  } finally {
    db.close();
  }
}

/** Grades that call every item of `packet` by `verdict`. */
function gradesFor(
  packet: Pick<Packet, "digest" | "observations" | "recommendations">,
  verdict: "confirmed" | "refuted",
  packetPath: string,
) {
  const started = Math.floor(statSync(packetPath).mtimeMs);
  const now = Math.max(currentMs(), started);
  const graded = (items: { item: string }[]) =>
    items.map(({ item }) => ({ item, verdict, evidence: ["the two commits"] }));
  return {
    version: 1,
    packet: packet.digest,
    grader: GRADER,
    produced_neither_report: true,
    started_at: isoFromMs(started),
    finished_at: isoFromMs(now),
    minutes: Math.ceil((now - started) / 60_000),
    observations: graded(packet.observations),
    recommendations: graded(packet.recommendations),
  };
}

/** Seal a study of its own, told apart by its seed. */
const sealed = (seed: string, over: object = {}) =>
  done("prepare", "--study", bed.study({ seed, ...over }));

/** Every file under the Jig home's private directory. */
const privateFiles = (): string[] =>
  readdirSync(join(bed.host.dir, "procedures"), {
    recursive: true,
    encoding: "utf8",
  }).sort();

describe("prepare", () => {
  test(
    "without a grants file says everything that is missing, and what it would have run, and writes nothing",
    async () => {
      const bare = await studyBed();
      rmSync(bare.host.sources.grantsFile);
      const before = readdirSync(bare.host.dir, { recursive: true }).length;
      const file = bare.study({
        grader: null,
        criteria: {
          minimum_pairs: 20,
          most_introduced_alarms: 1,
          least_additions: 2,
        },
      });
      const said = await start(bare.host, "replay.ts", [
        "prepare",
        "--study",
        file,
      ]).said;
      expect(said).toMatchObject({ exitCode: 1, refusal: { code: "blocked" } });
      const { procedures, notes, blockers, study } =
        said.out as Prints["prepare"];
      expect(study).toBeNull();
      const lacking = blockers
        .filter(({ kind }) => kind !== "isolation")
        .map(({ kind, instance }) => [kind, instance]);
      expect(lacking.toSorted()).toEqual([
        ["grader", null],
        ["inference", "machine-defaults"],
        ["inference", "service-tests"],
      ]);
      expect(
        procedures.map(({ instance, counts, cases, exclusions }) => [
          instance,
          counts.ordinary,
          cases.length,
          exclusions.length,
        ]),
      ).toEqual([
        ["service-tests", 3, 5, 0],
        ["machine-defaults", 2, 2, 3],
      ]);
      expect(notes).toEqual([
        expect.stringContaining("3 of the 3 ordinary cases of service-tests"),
        expect.stringContaining(
          "2 of the 2 ordinary cases of machine-defaults",
        ),
      ]);
      // The throwaway home of the process is the one thing that is new.
      expect(
        readdirSync(bare.host.dir, { recursive: true }).length - before,
      ).toBe(1);
      bare.host.cleanup();
    },
    TIMEOUT,
  );

  test("of a range that does not enumerate stops, and selects nothing", async () => {
    const range = { end: bed.heads.unowned, base: bed.base, count: 4 };
    const said = await replay("prepare", "--study", bed.study({ range }));
    expect(said).toMatchObject({
      exitCode: 1,
      out: null,
      refusal: { code: "range" },
    });
  });

  test("without its study, and an unknown command, are usage errors", async () => {
    expectSpawnExit(await replay("prepare"), 2);
    expectSpawnExit(await replay("perform"), 2);
    expect(await replay("run", "--study-id", "f".repeat(64))).toMatchObject({
      exitCode: 1,
      refusal: { code: "unknown-study" },
    });
  });
});

describe("a sealed study", () => {
  confinedTest(
    "is the same one when nothing changed, and holds no text of its evidence beside the store",
    async () => {
      const file = bed.study({ seed: "same" });
      const first = await done("prepare", "--study", file);
      const files = privateFiles();
      const second = await done("prepare", "--study", file);
      expect(second).toMatchObject({ study: first.study, created: false });
      expect(privateFiles()).toEqual(files);
      const path = join(first.directory, "sealed.json");
      const seal = readFileSync(path, "utf8");
      expect(seal).not.toContain("whether the review runs");
      // Whoever lowers a threshold after the results has another study.
      writeFileSync(
        path,
        seal.replace('"least_additions": 2', '"least_additions": 0'),
      );
      const damaged = { exitCode: 1, refusal: { code: "damaged" } };
      expect(await replay("report", "--study-id", first.study)).toMatchObject(
        damaged,
      );
      // Nor is it enough to make the store's record agree with the file.
      const { plan, runs } = read<Sealed>(path);
      const db = new Database(
        join(dirname(dirname(first.directory)), "state.sqlite"),
      );
      const { body } = db
        .query<{ body: string }, [string]>(
          "SELECT body FROM studies WHERE id = ?",
        )
        .get(first.study) as { body: string };
      const record = JSON.parse(body);
      for (const source of record.sources)
        if (source.name === "seal") source.revision = digestOf({ plan, runs });
      db.run("UPDATE studies SET body = ? WHERE id = ?", [
        JSON.stringify(record),
        first.study,
      ]);
      db.close();
      expect(await replay("report", "--study-id", first.study)).toMatchObject(
        damaged,
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "asks nobody once its grant is withdrawn",
    async () => {
      const { study: id } = await sealed("withdrawn");
      const asked = server.requests.length;
      bed.host.grant((doc) => {
        doc.repositories = {};
      });
      try {
        const said = await replay("run", "--study-id", id);
        expect(said).toMatchObject({
          exitCode: 1,
          refusal: { code: "blocked" },
        });
        expect(said.refusal?.reason).toContain("inference: service-tests");
        expect(server.requests).toHaveLength(asked);
      } finally {
        grantPilot(bed.host);
      }
    },
    TIMEOUT,
  );

  confinedTest(
    "is not run on another route than the sealed one",
    async () => {
      judging(server, "confirm");
      const file = bed.study({ seed: "drifted" });
      const { study: id } = await done("prepare", "--study", file);
      const asked = server.requests.length;
      bed.host.machine((doc) => {
        const [account] = doc.accounts;
        if (account !== undefined)
          account.spend_cap = { daily: "4.00", timezone: "UTC" };
      });
      try {
        expect(await replay("run", "--study-id", id)).toMatchObject({
          exitCode: 1,
          refusal: { code: "route-drift" },
        });
        expect(server.requests).toHaveLength(asked);
        // What it probes is the same on every route.
        expect(await done("verify", "--study-id", id)).toMatchObject({
          manifests: 7,
          different: [],
        });
        // The same file is another study on this route, with attempts of its own.
        const other = await done("prepare", "--study", file);
        expect(other).toMatchObject({ created: true });
        expect(other.study).not.toBe(id);
        const { procedures } = await done("run", "--study-id", other.study);
        expect(procedures.map(({ complete }) => complete)).toEqual([5, 2]);
        expect(server.requests).toHaveLength(asked + 7);
        await done("report", "--study-id", other.study);
      } finally {
        bed.host.machine();
      }
      const own = await done("run", "--study-id", id);
      expect(own.procedures.map(({ complete }) => complete)).toEqual([5, 2]);
      expect(server.requests).toHaveLength(asked + 14);
    },
    TIMEOUT,
  );

  confinedTest(
    "is not run once its file says something else",
    async () => {
      const file = bed.study({ seed: "edited" });
      const { study: id } = await done("prepare", "--study", file);
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace("sample: 30", "sample: 2"),
      );
      for (const command of ["run", "verify"])
        expect(await replay(command, "--study-id", id)).toMatchObject({
          exitCode: 1,
          refusal: {
            code: "changed",
            reason: expect.stringContaining("starts a new study"),
          },
        });
    },
    TIMEOUT,
  );

  confinedTest(
    "is neither run nor verified when Git gives other evidence than was sealed",
    async () => {
      const file = bed.study({ seed: "tampered" });
      const { study: id } = await done("prepare", "--study", file);
      const asked = server.requests.length;
      const { repo, heads } = bed;
      const blob = repo.git("rev-parse", `${heads.right}:${REFERENCE}`);
      const object = join(
        repo.gitDir,
        "objects",
        blob.slice(0, 2),
        blob.slice(2),
      );
      const before = readFileSync(object);
      const other = documented({
        "progress_review.enabled": "`false`; another text",
      });
      rmSync(object);
      writeFileSync(
        object,
        deflateSync(`blob ${Buffer.byteLength(other)}\0${other}`),
      );
      try {
        const named = `c-${heads.right.slice(0, 16)}`;
        const ran = await replay("run", "--study-id", id);
        expect(ran).toMatchObject({
          exitCode: 1,
          refusal: { code: "changed" },
        });
        expect(ran.refusal?.reason).toContain(named);
        expect(server.requests).toHaveLength(asked);
        const verified = await replay("verify", "--study-id", id);
        expect(verified).toMatchObject({
          exitCode: 1,
          refusal: { code: "different" },
        });
        expect((verified.out as Prints["verify"]).different).toContainEqual({
          instance: "machine-defaults",
          case: named,
          what: "the evidence is not what was sealed",
        });
        // Sealed beside the first, it would take up the first one's attempts.
        expect(await replay("prepare", "--study", file)).toMatchObject({
          exitCode: 1,
          refusal: { code: "conflict", reason: expect.stringContaining(id) },
        });
      } finally {
        rmSync(object);
        writeFileSync(object, before);
      }
    },
    TIMEOUT,
  );

  confinedTest(
    "keeps its grading packet until the store's texts expire",
    async () => {
      judging(server, "confirm");
      const { study: id } = await sealed("expiring");
      const { packet } = await done("run", "--study-id", id);
      const { claim } = read<Packet>(packet).observations[0] ?? { claim: "" };
      expect(claim).not.toBe("");
      const expired = await start(bed.host, "store/cli.ts", [
        "expire",
        "--repository",
        REPOSITORY,
        "--retention-days",
        "0",
      ]).said;
      expectSpawnExit(expired, 0, "expire");
      expect(existsSync(packet)).toBe(false);
      const { json } = await done("report", "--study-id", id);
      expect(existsSync(packet)).toBe(false);
      const { procedures, grading } = read<StudyReport>(json);
      expect(grading.state).toBe("no-packet");
      expect(procedures[1]?.groups[0]).toMatchObject({ complete: 2 });
      const held = privateFiles()
        .filter((name) => /\.(?:json|md)$/.test(name))
        .map((name) =>
          readFileSync(join(bed.host.dir, "procedures", name), "utf8"),
        );
      expect(held.filter((text) => text.includes(claim))).toEqual([]);
      expect(await replay("run", "--study-id", id)).toMatchObject({
        exitCode: 1,
        refusal: { code: "expired-text" },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "that is stopped reports what it has, and goes on from there without asking again",
    async () => {
      judging(server, "confirm");
      const { study: id } = await sealed("stopped");
      const { respond } = server;
      const asked = server.requests.length;
      const running = start(bed.host, "replay.ts", ["run", "--study-id", id]);
      server.respond = async (name) => {
        if (server.requests.length === asked + 2) {
          running.stop();
          // It ends before it has this answer.
          await running.said;
        }
        return respond(name);
      };
      const ran = await running.said;
      server.respond = respond;
      expect(ran).toMatchObject({ exitCode: 1, refusal: { code: "stopped" } });
      expect((ran.out as Prints["run"]).procedures).toMatchObject([
        { instance: "service-tests", complete: 1, ended: false },
        { instance: "machine-defaults", complete: 0, ended: false },
      ]);
      expect(server.requests).toHaveLength(asked + 2);

      const report = await done("report", "--study-id", id);
      for (const { verdict, rule, reasons } of report.verdicts) {
        expect({ verdict, rule }).toEqual({
          verdict: "collect-evidence",
          rule: 1,
        });
        expect(reasons[0]).toContain("before every case was done");
      }
      const [ci] = read<StudyReport>(report.json).procedures;
      expect(ci?.charges.held).toBeGreaterThan(0);

      const packet = join(dirname(report.json), "packet.json");
      const files = [packet, join(dirname(report.json), "key.json")] as const;
      const early = files.map((path) => readFileSync(path, "utf8"));

      const on = await done("run", "--study-id", id);
      expect(on.procedures).toMatchObject([
        {
          complete: 4,
          ended: true,
          reasons: [{ code: "cancelled" }],
        },
        { complete: 2, ended: true, reasons: [] },
      ]);
      // Seven cases, each asked about once, the one that was cut short too.
      expect(server.requests).toHaveLength(asked + 7);

      // A packet that an interrupted run left behind is neither graded nor reported on.
      const whole = read<Packet>(packet).digest;
      for (const [at, path] of files.entries())
        writeFileSync(path, early[at] ?? "");
      const old = read<Packet>(packet);
      expect(old.digest).not.toBe(whole);
      const grades = join(dirname(packet), "..", "graded-early.json");
      writeFileSync(
        grades,
        JSON.stringify(gradesFor(old, "confirmed", packet)),
      );
      const grading = ["--study-id", id, "--verdicts", grades];
      const refused = { exitCode: 1, refusal: { code: "other-packet" } };
      expect(await replay("grade", ...grading)).toMatchObject(refused);
      await done("report", "--study-id", id);
      expect(read<Packet>(packet).digest).toBe(whole);
      expect(await replay("grade", ...grading)).toMatchObject(refused);
    },
    TIMEOUT,
  );

  confinedTest(
    "takes no grades and no second run while one adds to its packet, nor grades of what a killed one left behind",
    async () => {
      judging(server, "confirm");
      const { study: id, directory } = await sealed("graded-midway");
      const { respond } = server;
      const asked = server.requests.length;
      const first = start(bed.host, "replay.ts", ["run", "--study-id", id]);
      server.respond = async (name) => {
        if (server.requests.length === asked + 2) {
          first.stop();
          await first.said;
        }
        return respond(name);
      };
      expect(await first.said).toMatchObject({ exitCode: 1 });
      const grades = join(directory, "..", "graded-midway.json");
      const early = read<Packet>(join(directory, "packet.json"));
      writeFileSync(
        grades,
        JSON.stringify(
          gradesFor(early, "confirmed", join(directory, "packet.json")),
        ),
      );
      const grade = () =>
        replay("grade", "--study-id", id, "--verdicts", grades);

      const second = start(bed.host, "replay.ts", ["run", "--study-id", id]);
      const during: unknown[] = [];
      server.respond = async (name) => {
        if (server.requests.length === asked + 4) {
          during.push(await grade(), await replay("run", "--study-id", id));
          second.kill();
          await second.said;
        }
        return respond(name);
      };
      await second.said;
      server.respond = respond;
      const running = { exitCode: 1, refusal: { code: "running" } };
      expect(during).toMatchObject([running, running]);
      // The pair it completed is in the attempts store alone by now.
      expect(await grade()).toMatchObject({
        exitCode: 1,
        refusal: { code: "other-packet" },
      });
      const { procedures } = await done("run", "--study-id", id);
      expect(procedures.map(({ complete }) => complete)).toEqual([3, 2]);
      expect(server.requests).toHaveLength(asked + 7);
    },
    TIMEOUT,
  );

  confinedTest(
    "asks nobody more once the words of its first pairs have expired",
    async () => {
      judging(server, "confirm");
      const { study: id } = await sealed("expired-early");
      const { respond } = server;
      const asked = server.requests.length;
      const running = start(bed.host, "replay.ts", ["run", "--study-id", id]);
      server.respond = async (name) => {
        if (server.requests.length === asked + 6) {
          running.stop();
          await running.said;
        }
        return respond(name);
      };
      expect(await running.said).toMatchObject({ exitCode: 1 });
      server.respond = respond;
      const expired = await start(bed.host, "store/cli.ts", [
        ...["expire", "--repository", REPOSITORY, "--retention-days", "0"],
      ]).said;
      expectSpawnExit(expired, 0, "expire");
      expect(await replay("run", "--study-id", id)).toMatchObject({
        exitCode: 1,
        refusal: { code: "expired-text" },
      });
      expect(server.requests).toHaveLength(asked + 6);
    },
    TIMEOUT,
  );
});

describe("recheck", () => {
  /** The store's record of a correction of the wrong default, and the name the store gives it. */
  async function corrected(): Promise<string> {
    const finding = findingId(
      REPOSITORY,
      "machine-defaults",
      "progress_review.enabled",
      "stale-default",
    );
    const HOUR = 3_600_000;
    const [at, soon, later] = [0, HOUR, 7 * 24 * HOUR].map((ms) =>
      isoFromMs(currentMs() + ms),
    );
    const window = {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-31T00:00:00.000Z",
    };
    const file = join(bed.host.dir, "intervention.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        type: "intervention",
        finding,
        intervention: { repository: REPOSITORY, change: "1", at },
        goal: {
          effect: "the reference says what the code does",
          scope: "progress_review.enabled",
          baseline: { value: 1, unit: "wrong entries", window },
          direction: "decrease",
          regressionTolerance: 0,
          comparisonWindow: { from: soon, to: later },
          owner: GRADER,
          dueDate: later,
          reconsider: ["the setting is removed"],
        },
        correctedRevision: bed.heads.right,
        requiredProbes: ["omission", "explicit"],
        reopening: "the entry is wrong again",
      }),
    );
    const said = await start(bed.host, "store/cli.ts", [
      "record",
      "--repository",
      REPOSITORY,
      "--file",
      file,
    ]).said;
    expectSpawnExit(said, 0, "record");
    return (said.out as { id: string }).id;
  }

  confinedTest(
    "runs a case's probes again at its correction, asks nobody, and settles nothing",
    async () => {
      judging(server, "confirm");
      const { heads } = bed;
      const incident = {
        instance: "machine-defaults",
        incidents: [heads.wrong],
        clean: [],
        controls: [],
      };
      const { study: id } = await sealed("rechecked", {
        sample: 1,
        known: [incident],
      });
      const name = `c-${heads.wrong.slice(0, 16)}`;
      const at = (commit: string, ...more: string[]) =>
        replay(
          ...["recheck", "--study-id", id, "--case", name],
          ...["--corrected", commit, ...more],
        );
      expect(await at(heads.right)).toMatchObject({
        exitCode: 1,
        refusal: { code: "no-report" },
      });
      await done("run", "--study-id", id);
      const asked = server.requests.length;

      const probes = (result: string) => [
        {
          setting: "progress_review.enabled",
          probes: [
            { probe: "omission", result },
            { probe: "explicit", result },
          ],
        },
      ];
      const key = await corrected();
      const held = await at(heads.right, "--intervention", key);
      expect(held).toMatchObject({
        exitCode: 0,
        out: {
          ok: true,
          coverage: "complete",
          recorded: true,
          settings: probes("pass"),
        },
      });
      // A later commit that does not touch the setting is looked at all the same.
      expect(await at(heads.unowned)).toMatchObject({
        exitCode: 0,
        out: { recorded: false, settings: probes("pass") },
      });
      expect(await at(heads.wrong)).toMatchObject({
        exitCode: 1,
        out: { settings: probes("cause-found") },
        refusal: { code: "not-corrected" },
      });
      expect(await at(heads.right, "--intervention", "none")).toMatchObject({
        exitCode: 1,
        refusal: { code: "unknown-intervention" },
      });
      expect(server.requests).toHaveLength(asked);

      const store = await start(bed.host, "store/cli.ts", [
        "report",
        "--repository",
        REPOSITORY,
      ]).said;
      const { json } = store.out as { json: string };
      expect(
        read<{ interventions: object[] }>(json).interventions,
      ).toMatchObject([
        {
          key,
          verdict: "pending",
          rechecks: [{ source: "historical-replay", effect: "none" }],
        },
      ]);
    },
    TIMEOUT,
  );
});

describe("a study", () => {
  confinedTest(
    "goes from its file to its report, and asks nobody twice",
    async () => {
      judging(server, "dismiss");
      const asked = server.requests.length;
      const made = await done("prepare", "--study", bed.study());
      const { study: id, directory } = made;
      expect(made).toMatchObject({
        ok: true,
        created: true,
        blockers: [],
        costs: read<Sealed>(join(directory, "sealed.json")).runs.map(
          ({ instance, maximum_micros }) => ({ instance, maximum_micros }),
        ),
      });
      expect(made.costs).toHaveLength(2);
      expect(server.requests).toHaveLength(asked);
      const step = <C extends keyof Prints>(name: C, ...more: string[]) =>
        done(name, "--study-id", id, ...more);

      const ran = await step("run");
      const whole = [
        { instance: "service-tests", cases: 5, complete: 5 },
        { instance: "machine-defaults", cases: 2, complete: 2 },
      ].map((one) => ({ ...one, ended: true, unclosed: 0, reasons: [] }));
      expect(ran.procedures).toEqual(whole);
      expect(server.requests).toHaveLength(asked + 7);

      const packet = readFileSync(ran.packet, "utf8");
      const again = await step("run");
      expect(again.procedures).toEqual(whole);
      expect(server.requests).toHaveLength(asked + 7);
      expect(readFileSync(ran.packet, "utf8")).toBe(packet);

      const attempts = attemptsMade();
      expect(await step("verify")).toMatchObject({
        manifests: 7,
        checks: 7,
        different: [],
      });
      expect(attemptsMade()).toBe(attempts);
      expect(server.requests).toHaveLength(asked + 7);

      // Its responses are erased once, and the attempts, the charges and what the store holds stay.
      expect(await step("erase")).toMatchObject({
        erased: 14,
        walTruncated: true,
      });
      expect(await step("erase")).toMatchObject({
        erased: 0,
        walTruncated: true,
      });
      expect(attemptsMade()).toBe(attempts);
      expect(await step("verify")).toMatchObject({
        manifests: 7,
        checks: 7,
        different: [],
      });
      expect(server.requests).toHaveLength(asked + 7);

      const before = await step("report");
      // The ordinary changes to CI gave both reports nothing to say, so no grade is missing there.
      expect(before.verdicts).toMatchObject([
        { instance: "service-tests", verdict: "checks-alone", rule: 3 },
        { instance: "machine-defaults", verdict: "collect-evidence", rule: 1 },
      ]);

      const grades = join(directory, "..", "graded-by-hand.json");
      writeFileSync(
        grades,
        JSON.stringify(
          gradesFor(read<Packet>(ran.packet), "refuted", ran.packet),
        ),
      );
      expect(await step("grade", "--verdicts", grades)).toMatchObject({
        created: true,
      });
      expect(await step("grade", "--verdicts", grades)).toMatchObject({
        created: false,
      });
      const graded = read<Grades>(grades);
      const [first] = graded.observations;
      if (first !== undefined)
        graded.observations[0] = { ...first, evidence: ["another source"] };
      writeFileSync(grades, JSON.stringify(graded));
      const other = ["--study-id", id, "--verdicts", grades];
      expect(await replay("grade", ...other)).toMatchObject({
        exitCode: 1,
        refusal: { code: "conflict" },
      });
      expect(await replay("run", "--study-id", id)).toMatchObject({
        exitCode: 1,
        refusal: { code: "graded" },
      });

      const after = await step("report");
      // Every finding was wrong and the judge dismissed each, adding nothing.
      expect(after.verdicts).toMatchObject([
        { verdict: "checks-alone", rule: 3, basis: "simulated" },
        { verdict: "checks-alone", rule: 3, basis: "not-applicable" },
      ]);
      const { procedures, grading } = read<StudyReport>(after.json);
      expect(grading).toMatchObject({
        state: "graded",
        in_time: true,
        minutes: expect.any(Number),
      });
      const [ci, defaults] = procedures;
      expect(ci?.groups.map((one) => [one.cohort, one.complete])).toEqual([
        ["ordinary", 3],
        ["incident", 1],
        ["control", 1],
      ]);
      expect(defaults?.groups[0]?.effects).toMatchObject({
        gains: 0,
        losses: 0,
        avoided: 1,
        introduced: 0,
      });
      expect(defaults?.charges).toMatchObject({ of_failures: 0, held: 0 });
      expect(defaults?.charges.charged).toBeGreaterThan(0);
      for (const path of [after.json, after.markdown]) {
        const text = readFileSync(path, "utf8");
        for (const { claim } of read<Packet>(ran.packet).observations)
          expect(text).not.toContain(claim);
      }
      expect(readFileSync(after.markdown, "utf8")).toContain(
        "None is claimed.",
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "copies ended attempts into the store before it verifies their checks",
    async () => {
      judging(server, "confirm");
      const asked = server.requests.length;
      const { study: id } = await sealed("uncopied");
      await done("run", "--study-id", id);
      expect(server.requests).toHaveLength(asked + 7);
      // A process that died after recording its attempts left them outside the findings store.
      const db = new Database(
        join(bed.host.dir, "procedures", storeSlug(REPOSITORY), "state.sqlite"),
      );
      try {
        db.run("DELETE FROM settlements WHERE arm = 'check'");
      } finally {
        db.close();
      }
      expect(await done("verify", "--study-id", id)).toMatchObject({
        manifests: 7,
        checks: 7,
        different: [],
      });
      expect(server.requests).toHaveLength(asked + 7);
    },
    TIMEOUT,
  );
});
