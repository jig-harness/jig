// Scope: a tracker record that names more than one confirmed repository: its
// form, and that a record of one keeps the form every release reads.
import { expect, test } from "bun:test";
import { modeTransitionProblem } from "../history.ts";
import {
  confirmedRepositories,
  confirmsRepository,
  MAX_CONFIRMED_REPOSITORIES,
  parseModeRecord,
  sameTrackerBinding,
  serializeModeRecord,
  type TrackerBinding,
  trackerBindingProblem,
  withRepository,
} from "../mode-record.ts";
import { nextRecord } from "../changes.ts";
import { sha256Hex } from "../digest.ts";
import { recordText, START_MS } from "./fixtures.ts";

const repository = (repoId: string) => ({
  forgeId: "github.com",
  ownerId: "owner-1",
  repoId,
});
const ONE: TrackerBinding = {
  targetRepository: repository("repo-1"),
  namespaceKey: "ENG",
  namespaceName: "Engineering",
};
const TWO = withRepository(ONE, repository("repo-2"));

test("a second confirmed repository makes the record's second version, and one keeps the first", async () => {
  const first = parseModeRecord(recordText({ trackerBinding: ONE }));
  if (!first.ok) throw new Error("expected a record");
  expect(serializeModeRecord(first.value)).toStartWith('{"schemaVersion":1,');
  const latest = {
    latest: first.value,
    recordDigest: await sha256Hex(serializeModeRecord(first.value)),
  };
  const fields = {
    mode: "managed",
    pinnedInstanceId: first.value.pinnedInstanceId,
  } as const;
  const second = nextRecord(latest, START_MS, {
    ...fields,
    trackerBinding: TWO,
  });
  const text = serializeModeRecord(second);
  expect(text).toStartWith('{"schemaVersion":2,');
  expect(text).toContain(
    '"trackerBinding":{"targetRepository":{"forgeId":"github.com","ownerId":"owner-1","repoId":"repo-1"},"moreRepositories":[{"forgeId":"github.com","ownerId":"owner-1","repoId":"repo-2"}],"namespaceKey":"ENG","namespaceName":"Engineering"}',
  );
  expect(parseModeRecord(text)).toEqual({ ok: true, value: second });
  expect(modeTransitionProblem(first.value, second)).toBeNull();
  // Another set of repositories is another binding, so it takes a generation.
  expect(
    modeTransitionProblem(first.value, {
      ...second,
      authorityGeneration: first.value.authorityGeneration,
    }),
  ).not.toBeNull();
  // One repository again is the first version again.
  expect(
    nextRecord(latest, START_MS, { ...fields, trackerBinding: ONE })
      .schemaVersion,
  ).toBe(1);
});

test("a version that does not fit the repositories is corrupt", () => {
  const record = JSON.parse(recordText({ trackerBinding: ONE }));
  const isRead = (fields: object) =>
    parseModeRecord(`${JSON.stringify({ ...record, ...fields })}\n`).ok;
  expect(isRead({})).toBe(true);
  expect(isRead({ schemaVersion: 2 })).toBe(false);
  const { targetRepository, ...names } = ONE;
  const more = (moreRepositories: unknown) => ({
    trackerBinding: { targetRepository, moreRepositories, ...names },
  });
  const other = [repository("repo-2")];
  expect(isRead({ schemaVersion: 2, ...more(other) })).toBe(true);
  expect(isRead({ schemaVersion: 1, ...more(other) })).toBe(false);
  expect(isRead({ schemaVersion: 2, ...more([]) })).toBe(false);
  expect(isRead({ schemaVersion: 2, ...more(["repo-2"]) })).toBe(false);
});

test("a binding names each repository once, and not more than the limit", () => {
  expect(trackerBindingProblem(TWO)).toBeNull();
  expect(
    trackerBindingProblem(withRepository(ONE, repository("repo-1"))),
  ).toContain("twice");
  const many = (count: number) => ({
    ...ONE,
    moreRepositories: Array.from({ length: count }, (_, at) =>
      repository(`other-${at}`),
    ),
  });
  expect(
    trackerBindingProblem(many(MAX_CONFIRMED_REPOSITORIES - 1)),
  ).toBeNull();
  expect(trackerBindingProblem(many(MAX_CONFIRMED_REPOSITORIES))).toContain(
    "more than",
  );
});

test("only a named repository is confirmed", () => {
  expect(confirmedRepositories(undefined)).toEqual([]);
  expect(confirmedRepositories(TWO).map(({ repoId }) => repoId)).toEqual([
    "repo-1",
    "repo-2",
  ]);
  expect(confirmsRepository(TWO, repository("repo-2"))).toBe(true);
  expect(confirmsRepository(ONE, repository("repo-2"))).toBe(false);
  expect(
    confirmsRepository(TWO, { ...repository("repo-2"), ownerId: "owner-2" }),
  ).toBe(false);
  expect(sameTrackerBinding(ONE, TWO)).toBe(false);
});
