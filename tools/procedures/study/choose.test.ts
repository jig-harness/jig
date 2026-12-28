/** Drawing the cases of a study from a real history, with controls from outside its range. */
import { describe, expect, test } from "bun:test";
import { settled } from "../pilot/test-pilot.ts";
import { routedRepo } from "../pilot/test-routing.ts";
import { scratchRepo, type ScratchRepo } from "../test-repo.ts";
import { chooseCases } from "./choose.ts";
import type { Subject } from "./examine.ts";
import { caseNameOf } from "./select.ts";
import type { Known, Study } from "./study-file.ts";

const ci: Subject = {
  instance: "service-tests",
  paths: ["**"],
  context: ["changed_paths", "workflow_scope"],
};

/** A range of two changes over `repo`, and a commit beside it that no branch of the range has. */
function history(repo: ScratchRepo) {
  const commit = (name: string) => {
    repo.write(`docs/${name}.md`, `# ${name}\n`);
    return repo.commit(name);
  };
  const base = commit("first");
  const one = commit("one");
  repo.git("checkout", "-q", "-b", "private");
  const aside = commit("aside");
  repo.git("checkout", "-q", "main");
  const two = commit("two");
  return { base, one, two, aside };
}

function choose(
  repo: ScratchRepo,
  { base, end }: { base: string; end: string },
  known: Partial<Known>,
  subject: Subject = ci,
) {
  const study = {
    repository: "example/app",
    git_dir: repo.gitDir,
    range: { base, end, count: 2 },
    seed: "pilot-v1",
    sample: 30,
    development: [],
    exclude: [],
    known: [
      {
        instance: subject.instance,
        incidents: [],
        clean: [],
        controls: [],
        ...known,
      },
    ],
  } as unknown as Study;
  return chooseCases(study, [subject], null);
}

describe("an extra control", () => {
  const repo = routedRepo();
  const { base, one, two, aside } = history(repo);
  const range = { base, end: two };

  test("may be any commit of the object store, beside its first parent", async () => {
    const controls = [{ base: one, head: aside }];
    const [chosen] = settled(await choose(repo, range, { controls }));
    expect(chosen?.counts).toMatchObject({
      changes: 2,
      ordinary: 2,
      controls: 1,
    });
    expect(chosen?.cases.at(-1)).toMatchObject({
      case: caseNameOf(aside),
      base: one,
      head: aside,
      cohort: "control",
    });
  });

  test("that is excluded is kept out of cases and recorded with its exclusion reason", async () => {
    const narrowed: Subject = { ...ci, paths: ["packages/**"] };
    const controls = [{ base: one, head: aside }];
    const [chosen] = settled(await choose(repo, range, { controls }, narrowed));
    expect(chosen?.cases).toEqual([]);
    expect(chosen?.counts).toMatchObject({ controls: 0, excluded: 3 });
    expect(chosen?.exclusions).toContainEqual({
      case: caseNameOf(aside),
      head: aside,
      reason: expect.any(String),
    });
  });

  test("compared with another commit, or in no store, stops the study", async () => {
    for (const control of [
      { base, head: aside },
      { base: one, head: "e".repeat(40) },
    ])
      expect(await choose(repo, range, { controls: [control] })).toMatchObject({
        ok: false,
      });
  });
});

test("only a study with incidents needs the catalog at the range's end", async () => {
  const repo = scratchRepo();
  const { base, one, two } = history(repo);
  const range = { base, end: two };
  expect((await choose(repo, range, {})).ok).toBe(true);
  expect(await choose(repo, range, { incidents: [one] })).toMatchObject({
    ok: false,
    failure: { code: "selection" },
  });
});
