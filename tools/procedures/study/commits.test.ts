import { describe, expect, test } from "bun:test";
import { settled } from "../pilot/test-pilot.ts";
import { GIT_ENV, scratchRepo } from "../test-repo.ts";
import { changeAt, firstParentChanges } from "./commits.ts";

const REPOSITORY = "example/app";

/** A history of five commits on main, the third of which merged a branch of one. */
function history() {
  const repo = scratchRepo();
  const commit = (name: string) => {
    repo.write(`${name}.txt`, `${name}\n`);
    return repo.commit(name);
  };
  const main = [commit("one"), commit("two")];
  repo.git("checkout", "-q", "-b", "side");
  const side = commit("side");
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--no-ff", "-m", "three", "side");
  main.push(repo.git("rev-parse", "HEAD"), commit("four"), commit("five"));
  return { repo, main, side };
}

const { repo, main, side } = history();
const source = { gitDir: repo.gitDir, repository: REPOSITORY };
const at = (n: number) => main[n] as string;

describe("a range of first-parent changes", () => {
  test("lists each with its parent, oldest first, and a merge by its first parent alone", async () => {
    const range = { end: at(4), base: at(0), count: 4 };
    const changes = settled(await firstParentChanges(source, range));
    expect(changes.map((one) => [one.base, one.head])).toEqual([
      [at(0), at(1)],
      [at(1), at(2)],
      [at(2), at(3)],
      [at(3), at(4)],
    ]);
    expect(JSON.stringify(changes)).not.toContain(side);
    expect(new Set(changes.map((one) => one.at))).toEqual(
      new Set([(GIT_ENV.GIT_COMMITTER_DATE as string).replace("Z", ".000Z")]),
    );
  });

  const wrong: [
    what: string,
    range: Parameters<typeof firstParentChanges>[1],
  ][] = [
    ["more commits than it says", { end: at(4), base: at(0), count: 3 }],
    ["fewer commits than it says", { end: at(4), base: at(0), count: 5 }],
    ["a base on a side branch", { end: at(4), base: side, count: 4 }],
    [
      "an end that is not there",
      { end: "e".repeat(40), base: at(0), count: 4 },
    ],
  ];
  for (const [what, range] of wrong)
    test(`with ${what} does not enumerate, so the study stops`, async () => {
      expect(await firstParentChanges(source, range)).toMatchObject({
        ok: false,
        failure: { code: "range" },
      });
    });

  test("ignores what the repository's own settings and replacements say", async () => {
    const { repo: own, main: ids } = history();
    own.git("replace", ids[4] as string, ids[1] as string);
    const changes = settled(
      await firstParentChanges(
        { gitDir: own.gitDir, repository: REPOSITORY },
        { end: ids[4] as string, base: ids[0] as string, count: 4 },
      ),
    );
    expect(changes).toHaveLength(4);
  });
});

test("a commit anywhere in the object store is found with its first parent and its committer's time", async () => {
  expect(settled(await changeAt(source, side))).toEqual({
    head: side,
    base: at(1),
    at: "2026-01-02T03:04:05.000Z",
  });
  for (const none of ["e".repeat(40), at(0), side.slice(0, 12), "--all"])
    expect(await changeAt(source, none)).toMatchObject({
      ok: false,
      failure: { code: "range" },
    });
});
