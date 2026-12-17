/** What a person is told of a selection, and which words of this machine no evidence may hold. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostSources } from "../grants.ts";
import { examineHost } from "../examination.ts";
import type { StudyHost } from "./host.ts";
import { notesOn, policyOf, readArchive, readyStudy } from "./prepare.ts";
import { readStudy, type Study } from "./study-file.ts";
import { settled } from "../pilot/test-pilot.ts";
import { privateCopy } from "./test-study.ts";
import { scratch } from "../test-repo.ts";

const env = { JIG_HOME: "/example/jig-home" };
const host: StudyHost = {
  env,
  grants: hostSources(env),
  examine: () => examineHost(),
  now: () => 0,
};

describe("the words no evidence may hold", () => {
  test("are every place the study names, where it lies, and what its file adds", () => {
    const file = privateCopy((text) =>
      text
        .replace("/path/to/jig/.git", "/example/checkout/.git")
        .replace("/path/to/maintenance/.git", "/example/catalog")
        .replace("ci_run_archive: null", "ci_run_archive: /example/runs.json")
        .replace("sensitive: []", "sensitive: [example-host]"),
    );
    const { exact } = policyOf(settled(readStudy(file)), host);
    expect(exact).toEqual(
      expect.arrayContaining([
        "/example/jig-home",
        "/example/checkout/.git",
        "/example/catalog",
        "/example/runs.json",
        dirname(file),
        "example-host",
      ]),
    );
  });
});

describe("the notes on a selection", () => {
  const study = settled(readStudy(privateCopy()));
  const cases = (count: number, eligibility: string) =>
    Array.from({ length: count }, () => ({ cohort: "ordinary", eligibility }));
  const selection = (
    ordinary: number,
    unmatched: string[] = [],
    unknown = 0,
  ) => ({
    instance: "service-tests",
    cases: [
      ...cases(ordinary, "eligible"),
      ...cases(unknown, "unknown"),
      { cohort: "control", eligibility: "eligible" },
    ],
    exclusions: [],
    unread: [] as { case: string; reason: string }[],
    unmatched,
  });

  test("say when a verdict on the judge is out of reach", () => {
    const least = study.criteria.minimum_pairs;
    const notes = (ordinary: number, unknown = 0) =>
      notesOn({
        study,
        archive: null,
        selections: [selection(ordinary, [], unknown) as never],
      });
    expect(notes(least)).toEqual([]);
    expect(notes(least - 1, 11)).toEqual([
      expect.stringContaining(
        `${least - 1} of the ${least + 10} ordinary cases`,
      ),
    ]);
    expect(notes(least - 1)).toEqual([
      expect.stringContaining("can only end in collecting evidence"),
    ]);
  });

  test("count no case whose frozen evidence has a gap", () => {
    const least = study.criteria.minimum_pairs;
    const ordinary = Array.from({ length: least }, (_, at) => ({
      case: `c-${at}`,
      cohort: "ordinary",
      eligibility: "eligible",
    }));
    const selected = {
      study,
      archive: null,
      selections: [{ ...selection(0), cases: ordinary } as never],
    };
    const runs = (instance: string) => [
      {
        input: { instance: { id: instance } },
        cases: ordinary.map((one, at) => ({
          snapshot: { manifest: one },
          incomplete: at === 0 ? { code: "partial-evidence" } : null,
        })),
      } as never,
    ];
    expect(notesOn(selected, runs("another"))).toEqual([]);
    expect(notesOn(selected, runs("service-tests"))).toEqual([
      expect.stringContaining(`${least - 1} of the ${least} ordinary cases`),
    ]);
  });

  test("name an incident with no clean change beside it", () => {
    const selections = [selection(20, ["c-0123456789abcdef"]) as never];
    expect(notesOn({ study, archive: null, selections })).toEqual([
      expect.stringContaining("c-0123456789abcdef"),
    ]);
  });
});

describe("the notes on changes nobody could read", () => {
  test("say how many stay in the pool, and why the first one does", () => {
    const study = settled(readStudy(privateCopy()));
    const one = {
      instance: "service-tests",
      cases: Array.from({ length: study.criteria.minimum_pairs }, () => ({
        cohort: "ordinary",
        eligibility: "eligible",
      })),
      unread: [{ case: "c-1", reason: "git gave no answer in time" }],
      unmatched: [],
    };
    const selections = [one as never];
    expect(notesOn({ study, archive: null, selections })).toEqual([
      "service-tests has 1 changes that could not be read. They stay in the pool and make no complete pair. The first is c-1: git gave no answer in time",
    ]);
  });
});

describe("a study that is stopped", () => {
  test("stops before it freezes a case when its caller's signal has already ended", async () => {
    const study = settled(readStudy(privateCopy()));
    const made = await readyStudy(
      { study, archive: null, selections: [] },
      host,
      undefined,
      AbortSignal.abort(),
    );
    expect(made).toMatchObject({ ok: false, failure: { code: "stopped" } });
  });
});

describe("the archived CI runs", () => {
  const path = join(scratch("archive"), "runs.json");
  const read = (ci_run_archive: string | null) =>
    readArchive({ ci_run_archive } as Study);

  test("are nothing when the study names none, and what their file says otherwise", () => {
    expect(read(null)).toEqual({ ok: true, value: null });
    writeFileSync(path, '{"version":1,"runs":[]}');
    expect(read(path)).toEqual({ ok: true, value: { version: 1, runs: [] } });
  });

  test("are never taken for none when their file cannot be read or is empty", () => {
    const refused = { ok: false, failure: { code: "invalid-study" } };
    expect(read(`${path}.other`)).toMatchObject(refused);
    for (const text of ["null", "", '{"version":']) {
      writeFileSync(path, text);
      expect(read(path)).toMatchObject(refused);
    }
  });
});
