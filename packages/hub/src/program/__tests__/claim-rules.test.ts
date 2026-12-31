// What a claim asks about a repository, from the configuration read last.
import { expect, test } from "bun:test";
import { parseTrackerLabels } from "../../../../../plugin/shared/tracker-labels.ts";
import { listedValuesOf } from "../../core/listed-values.ts";
import type { RepositoryPolicy } from "../../intake/github-reader-types.ts";
import { claimRulesFor } from "../claim-rules.ts";
import type { IssueSource } from "../issue-offers.ts";

const REPOSITORY = { repositoryId: "1", owner: "owner", name: "one" };

const under = (policy: RepositoryPolicy | undefined) =>
  claimRulesFor({
    repositories: [REPOSITORY],
    // A listing remembers the branch alone, and that decides nothing here.
    reader: { knownBase: () => ({}), knownPolicy: () => policy },
  } as unknown as IssueSource);

const configured = (config: Record<string, unknown>) =>
  under({
    pickupMarks: parseTrackerLabels(config),
    listed: listedValuesOf(config),
  });
const marked = (labels: object) =>
  configured({ issue_tracker: { labels } }).isEpic;

test("the label roles of the repository decide", () => {
  const isEpic = marked({ epic: "initiative" });
  expect(isEpic("1", { labels: ["Initiative"], nativeType: null })).toBe(true);
  expect(isEpic("1", { labels: ["epic"], nativeType: null })).toBe(false);
  // Without a type that makes an epic, one that nobody read changes nothing.
  expect(isEpic("1", { labels: [], nativeType: undefined })).toBe(false);
});

test("a native type counts where the repository names it", () => {
  const isEpic = marked({ epic_types: ["Epic"] });
  expect(isEpic("1", { labels: [], nativeType: "epic" })).toBe(true);
  expect(isEpic("1", { labels: [], nativeType: "Story" })).toBe(false);
  expect(isEpic("1", { labels: [], nativeType: null })).toBe(false);
  expect(isEpic("1", { labels: [], nativeType: undefined })).toBeUndefined();
  expect(isEpic("1", { labels: ["epic"], nativeType: undefined })).toBe(true);
});

test("a configuration without roles has the default ones", () => {
  const { isEpic } = configured({});
  expect(isEpic("1", { labels: ["epic"], nativeType: null })).toBe(true);
});

test("nothing is known without the repository or its configuration", () => {
  const issue = { labels: ["epic"], nativeType: "Epic" };
  for (const [rules, id] of [
    [under(undefined), "1"],
    [configured({}), "2"],
    [claimRulesFor(undefined), "1"],
  ] as const) {
    expect(rules.isEpic(id, issue)).toBeUndefined();
    expect(rules.listedValues(id)).toBeUndefined();
  }
  expect(configured({}).listedValues("1")?.area.size).toBe(0);
});
