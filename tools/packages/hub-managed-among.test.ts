// The pull requests of each item of a page, found through an index, are the
// ones the rule finds when it looks through every opened and taken pull
// request for each item.
import { expect, test } from "bun:test";
import {
  managedAmong,
  type OpenedPull,
} from "../../packages/hub/src/storage/publication.ts";

type Taken = { workId: string; pullId: string; repoId: string };

/** The rule, item by item. */
function byRule(
  ids: readonly string[],
  opened: readonly OpenedPull[],
  taken: readonly Taken[],
) {
  return new Map(
    ids.map((id) => {
      const [kind, forge, repository, number] = id.split(":");
      const openedBy = ({ workId, pullId }: OpenedPull) =>
        pullId === id ||
        (workId.startsWith(`issue:${forge}:${repository}:`) &&
          pullId.endsWith(`:${number}`));
      const own =
        kind === "pull"
          ? opened.filter(openedBy).map((pull) => ({ ...pull, pullId: id }))
          : opened.filter(({ workId }) => workId === id);
      return [
        id,
        [
          ...own,
          ...taken.filter(({ workId, pullId }) =>
            kind === "pull" ? pullId === id : workId === id,
          ),
        ],
      ] as const;
    }),
  );
}

/** A small generator that gives the same draws for the same seed. */
function draws(seed: number) {
  let state = seed;
  return <T>(items: readonly T[]): T => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return items[state % items.length] as T;
  };
}

const FORGES = ["github.com", "gitlab.com", "undefined"];
const REPOS = ["a/one", "a/two", "b/one", "undefined"];
const NUMBERS = ["1", "2", "12", "21", "undefined"];

function idsOf(pick: ReturnType<typeof draws>, n: number) {
  return Array.from({ length: n }, () =>
    pick([
      () => `pull:${pick(FORGES)}:${pick(REPOS)}:${pick(NUMBERS)}`,
      () => `issue:${pick(FORGES)}:${pick(REPOS)}:${pick(NUMBERS)}`,
      () => `issue:linear:${pick(["TEAM", "OPS"])}:${pick(NUMBERS)}`,
      () => pick(["pull", "pull:github.com", "issue:github.com:a/one", ""]),
      () => `pull:${pick(FORGES)}:${pick(REPOS)}`,
    ])(),
  );
}

function openedOf(pick: ReturnType<typeof draws>, n: number): OpenedPull[] {
  return Array.from({ length: n }, (_, attempt) => ({
    workId: pick([
      () => `issue:${pick(FORGES)}:${pick(REPOS)}:${pick(NUMBERS)}`,
      () => `issue:${pick(FORGES)}:${pick(REPOS)}:${pick(NUMBERS)}:more`,
      () => `issue:${pick(FORGES)}:${pick(REPOS)}`,
      () => `pull:${pick(FORGES)}:${pick(REPOS)}:${pick(NUMBERS)}`,
      () => `issue:linear:TEAM:${pick(NUMBERS)}`,
      () => pick(["issue", "", "issue:github.com"]),
    ])(),
    attempt,
    pullId: pick([
      () => `pull:${pick(FORGES)}:${pick(REPOS)}:${pick(NUMBERS)}`,
      () => pick(NUMBERS),
      () => `x:${pick(NUMBERS)}`,
      () => "",
    ])(),
    repoId: pick(REPOS),
    hostId: pick(["h1", "h2"]),
  }));
}

test("an item's pull requests are the rule's, in the rule's order", () => {
  let found = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const pick = draws(seed);
    const ids = idsOf(pick, 40);
    const opened = openedOf(pick, 60);
    const taken = openedOf(pick, 8).map(({ workId, pullId, repoId }) => ({
      workId,
      pullId,
      repoId,
    }));
    const want = byRule(ids, opened, taken);
    expect([seed, managedAmong(ids, opened, taken)]).toEqual([seed, want]);
    for (const list of want.values()) found += list.length;
  }
  // The draws reach items with pull requests, not only empty lists.
  expect(found).toBeGreaterThan(2_000);
});

test("one pull request that two ways name stands once", () => {
  const pull: OpenedPull = {
    workId: "issue:github.com:a/one:7",
    attempt: 1,
    pullId: "pull:github.com:a/one:12",
    repoId: "a/one",
    hostId: "h1",
  };
  const id = "pull:github.com:a/one:12";
  expect(managedAmong([id], [pull], []).get(id)).toEqual([pull]);
});
