import { describe, expect, test } from "bun:test";
import { settled } from "../pilot/test-pilot.ts";
import { routedRepo, WORKFLOW } from "../pilot/test-routing.ts";
import { scratchRepo, type ScratchRepo } from "../test-repo.ts";
import type { Change } from "./commits.ts";
import { areasAt, examineChanges, type Subject } from "./examine.ts";

const REPOSITORY = "example/app";
const REFERENCE = "plugin/CONFIGURATION.md";
const READER = "packages/harness/src/gc/config.ts";

const defaults: Subject = {
  instance: "machine-defaults",
  paths: ["plugin/**", "packages/harness/src/gc/**"],
  context: ["changed_paths", "configuration_reference", "setting_behavior"],
};
const ci: Subject = {
  instance: "service-tests",
  paths: ["**"],
  context: ["changed_paths", "workflow_scope"],
};

const reference = (enabled: string, every = "none; ignored") =>
  [
    "# Configuration",
    "",
    "| Setting | Default / meaning |",
    "| --- | --- |",
    `| \`receipts\` | ${enabled} |`,
    `| \`receipts_days\` | ${every} |`,
    "",
  ].join("\n");

const AT = "2026-01-02T03:04:05.000Z";

/** Every change of `repo` from its second commit on, one for each edit. */
function changesOf(
  repo: ScratchRepo,
  edits: ((repo: ScratchRepo) => void)[],
): Change[] {
  let base = repo.commit("first");
  return edits.map((edit, at) => {
    edit(repo);
    const head = repo.commit(`edit ${at}`);
    const change = { head, base, at: AT };
    base = head;
    return change;
  });
}

async function eligibility(
  repo: ScratchRepo,
  changes: Change[],
  subject: Subject,
  archive: unknown = null,
) {
  const source = { gitDir: repo.gitDir, repository: REPOSITORY };
  const examined = await examineChanges(source, changes, [subject], archive);
  return examined.map(({ of }) => of.get(subject.instance));
}

describe("a change for the procedure over machine settings", () => {
  const repo = scratchRepo();
  repo.write(REFERENCE, reference("`false`; whether it runs"));
  repo.write(READER, "export const on = false;\n");
  repo.write("README.md", "one\n");
  const changes = changesOf(repo, [
    (at) => at.write("README.md", "two\n"),
    (at) => at.write("plugin/other.ts", "export {};\n"),
    (at) =>
      at.write(REFERENCE, `${reference("`false`; whether it runs")}\nMore.\n`),
    (at) => at.write(REFERENCE, reference("`true`; whether it runs")),
    (at) => at.write(READER, "export const on = true;\n"),
    (at) => at.git("mv", READER, "packages/harness/src/gc/moved.ts"),
  ]);

  test("is out unless it edits a mapped setting's entry or reader, whatever else it edits", async () => {
    const [docs, code, prose, entry, reader, moved] = await eligibility(
      repo,
      changes,
      defaults,
    );
    expect(docs).toMatchObject({
      state: "excluded",
      reason: "no changed path is one the procedure selects",
    });
    for (const one of [code, prose])
      expect(one).toMatchObject({
        state: "excluded",
        reason: expect.stringContaining("edits no mapped setting"),
      });
    expect(entry).toEqual({
      state: "eligible",
      scope: "receipts",
      basis: "not-applicable",
      reason: null,
    });
    for (const one of [reader, moved])
      expect(one).toMatchObject({
        state: "eligible",
        scope: "receipts, receipts_days, hour",
      });
  });

  test("that cannot be read stays in the pool, marked", async () => {
    const gone = { head: "e".repeat(40), base: "d".repeat(40), at: AT };
    expect(await eligibility(repo, [gone], defaults)).toEqual([
      expect.objectContaining({
        state: "unknown",
        basis: "not-applicable",
        reason: expect.stringContaining("could not be read"),
      }),
    ]);
  });
});

describe("a change for the procedure over CI", () => {
  const repo = routedRepo();
  const [change] = changesOf(repo, [
    (at) => at.write("docs/guide.md", "# Another guide\n"),
  ]) as [Change];
  const of = (archive: unknown) => eligibility(repo, [change], ci, archive);
  const [merge, pull] = ["5".repeat(40), "4".repeat(40)];
  const run = { id: 7, attempt: 1 };
  const JOBS = ["change areas", "gates (linux, checks)", "gates"];
  const archive = (event: object, names = JOBS) => ({
    version: 1,
    runs: [
      {
        run,
        event: { name: "pull_request", label: null, labels: [], ...event },
        pull_request: {
          repository: REPOSITORY,
          base: change.base,
          head: pull,
          merged_as: change.head,
        },
        merge: {
          commit: merge,
          base: change.base,
          head: pull,
          tree: repo.git("rev-parse", `${change.head}^{tree}`),
        },
        workflow: { path: WORKFLOW, revision: merge },
        jobs: [
          ...names,
          "browser suite (linux, $" + "{{ matrix.shard }}/2)",
        ].map((name, at) => ({
          name,
          conclusion: at < names.length ? "success" : "skipped",
          seconds: 1,
          run_id: run.id,
          run_attempt: run.attempt,
        })),
      },
    ],
  });

  test("stays a simulation with a record of its run too, since none says whether somebody asked for every test", async () => {
    const simulated = {
      state: "eligible",
      scope: "repository",
      basis: "simulated",
      reason: null,
    };
    expect(await of(null)).toEqual([simulated] as never);
    expect(await of(archive({}, ["gates"]))).toEqual([simulated] as never);
    expect(await of(archive({}))).toEqual([simulated] as never);
  });

  test("is unknown, with the reason, when its workflow cannot be read, with or without an archive", async () => {
    const [broken] = changesOf(repo, [(at) => at.write(WORKFLOW, "jobs: [")]);
    for (const runs of [archive({}), null]) {
      const [read] = await eligibility(repo, [broken as Change], ci, runs);
      expect(read).toMatchObject({ state: "unknown", basis: "simulated" });
      expect(read?.reason).toBeTruthy();
    }
  });

  test("is out when the record says the run was held back or mirrored another", async () => {
    expect(
      await of(archive({ label: "ci:hold", labels: ["ci:hold"] })),
    ).toEqual([
      expect.objectContaining({
        state: "excluded",
        reason: expect.stringContaining("held"),
      }),
    ]);
    expect(
      await of(archive({ label: "area:docs", labels: ["area:docs"] })),
    ).toEqual([
      expect.objectContaining({
        state: "excluded",
        reason: expect.stringContaining("another run's result"),
      }),
    ]);
  });
});

describe("the areas a change is compared by", () => {
  test("come from every changed name under the catalog at the range's end", async () => {
    const repo = routedRepo();
    const changes = changesOf(repo, [
      (at) => at.write("services/ledger/book.ts", "export const book = 2;\n"),
      (at) => at.git("mv", "docs/guide.md", "services/ledger/guide.md"),
      (at) => at.write("services/ledger/book.ts", "export const book = 3;\n"),
    ]);
    const source = { gitDir: repo.gitDir, repository: REPOSITORY };
    const examined = await examineChanges(source, changes, [ci], null);
    const areas = settled(
      await areasAt(source, changes.at(-1) as Change, examined),
    );
    const [first, renamed, last] = changes.map(({ head }) => areas(head));
    expect(first).toBe(last as string);
    expect(renamed).not.toBe(first as string);
  });

  test("are unknown, and no change's equal, when the names could not be read", async () => {
    const repo = routedRepo();
    const [change] = changesOf(repo, [
      (at) => at.write("docs/guide.md", "# Another\n"),
    ]) as [Change];
    const source = { gitDir: repo.gitDir, repository: REPOSITORY };
    const gone = ["d", "e"].map((id) => ({
      head: id.repeat(40),
      base: "c".repeat(40),
      at: AT,
    }));
    const examined = await examineChanges(
      source,
      [...gone, change],
      [ci],
      null,
    );
    const areas = settled(await areasAt(source, change, examined));
    expect(areas("d".repeat(40))).not.toBe(areas("e".repeat(40)));
  });

  test("need a catalog that can be read", async () => {
    const repo = scratchRepo();
    const [change] = changesOf(repo, [(at) => at.write("a.txt", "a")]) as [
      Change,
    ];
    const source = { gitDir: repo.gitDir, repository: REPOSITORY };
    expect(await areasAt(source, change, [])).toMatchObject({
      ok: false,
      failure: { code: "selection" },
    });
  });
});
