import { JigError } from "../../../../plugin/shared/outcome.ts";
import { TrackerConfigError } from "../../../../plugin/shared/tracker/config-error.ts";
import { describe, expect, test } from "bun:test";
import type {
  Issue,
  IssuePatch,
  NewIssue,
  Tracker,
} from "../../../../plugin/shared/tracker/port.ts";
import { deferToTracker } from "../../../../packages/harness/src/skills/resolve-review-comments/lib/tracker-defer-batch.ts";
import { fileDeferred } from "../../../../packages/harness/src/skills/resolve-review-comments/file-deferred.ts";
import { withDeferredEntry } from "../../../../packages/harness/src/shared/review-threads/deferred-section.ts";
import { fileDriveDeferral } from "../../../../packages/harness/src/skills/resolve-review-comments/lib/drive-deferral.ts";
import { reviewConfig } from "../../../../plugin/shared/consumer.ts";
import { parseCatalog } from "../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import type { Taxonomy } from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import { fakeForge, PR_URL } from "./deferred-forge.ts";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";

function must<T>(value: T | null | undefined): T {
  if (value == null) throw new JigError("test", "Missing fixture value");
  return value;
}

function fixture(adapter: string) {
  const issues = new Map<string, Issue>();
  const created: NewIssue[] = [];
  const links: string[][] = [];
  const issue = (key: string, input: Partial<Issue> = {}): Issue => ({
    id: key,
    identifier: key,
    title: key,
    description: "",
    url: `https://example.test/${key}`,
    state: { name: "Backlog", type: "backlog" },
    labels: [],
    nativeType: null,
    isEpic: false,
    type: null,
    priority: 0,
    size: null,
    parent: null,
    children: [],
    assignee: null,
    project: null,
    ...input,
  });
  issues.set("SRC-1", issue("SRC-1", { parent: { identifier: "SRC-2" } }));
  issues.set("SRC-2", issue("SRC-2", { nativeType: "Epic", isEpic: true }));
  const tracker = {
    adapter,
    team: "EX",
    async searchIssues() {
      return [...issues.values()].filter((i) =>
        i.description.includes("defer-batch-key"),
      );
    },
    async getIssue(key: string) {
      return issues.get(key) ?? null;
    },
    async createIssue(input: NewIssue) {
      created.push(input);
      const key = `NEW-${created.length}`;
      issues.set(
        key,
        issue(key, {
          title: input.title,
          description: input.description,
          labels: input.labels,
          type: input.type ?? null,
          priority: input.priority ?? 0,
          size: input.size ?? null,
        }),
      );
      return { identifier: key, url: `https://example.test/${key}` };
    },
    async updateIssue(key: string, patch: IssuePatch) {
      const live = must(issues.get(key));
      Object.assign(live, patch);
      live.labels = [...new Set([...live.labels, ...(patch.addLabels ?? [])])];
    },
    async transition(key: string) {
      must(issues.get(key)).state = { name: "Backlog", type: "backlog" };
    },
    async listRelations(key: string) {
      return links
        .filter((l) => l[0] === key)
        .map((l) => ({ type: "related", issue: must(l[2]) }));
    },
    async relate(key: string, type: string, target: string) {
      links.push([key, type, target]);
    },
  } as unknown as Tracker;
  return { tracker, created, issues, links };
}

describe("tracker-independent deferral batches", () => {
  const deferral = {
    pr: "42",
    source: `${PR_URL}#discussion_r1`,
    recorded: { type: "bug", severity: "high", category: "correctness" },
    reason: "Needs a separate refactor",
    finding: "A finding",
  };

  test("an attended drive files a decided deferral directly with provenance", async () => {
    const f = fixture("github");
    const forge = fakeForge("");
    const result = await fileDriveDeferral(forge, deferral, (filedBy) =>
      deferToTracker(f.tracker, {
        repo: "example/project",
        pr: deferral.pr,
        type: deferral.recorded.type,
        identity: `Deferred finding: ${deferral.source}`,
        text: `${deferral.finding}\n\n${filedBy}`,
        category: deferral.recorded.category,
        priority: 2,
        labels: ["pr-followup"],
      }),
    );
    expect(result).toMatchObject({ identifier: "NEW-1", created: true });
    expect(f.created[0]?.description).toContain(
      "Filed by `/jig:drive-pr` from https://github.com/example/project/pull/42, without a person's confirmation: Needs a separate refactor",
    );
    expect(forge.writes).toBe(0);
  });

  test("a tracker refusal leaves a linked Deferred entry and names the refusal", async () => {
    const forge = fakeForge("");
    const result = await fileDriveDeferral(forge, deferral, async () => {
      throw new JigError("deferral", "The tracker refused the write");
    });
    expect(result).toEqual({
      link: `${PR_URL}#deferred`,
      added: true,
      why: "The tracker refused the write",
    });
    expect(forge.state.body).toContain(deferral.finding);
    expect(forge.state.body).toContain(deferral.reason);
  });

  test("a tracker configuration refusal leaves a linked Deferred entry", async () => {
    const forge = fakeForge("");
    const result = await fileDriveDeferral(forge, deferral, async () => {
      throw new TrackerConfigError("issue_tracker.team", "team is invalid");
    });
    expect(result).toMatchObject({
      link: `${PR_URL}#deferred`,
      why: "team is invalid",
    });
    expect(forge.state.body).toContain(deferral.finding);
  });

  test("retrospective filing leaves a category outside the review taxonomy for a person", async () => {
    const f = fixture("github");
    const forge = fakeForge(
      withDeferredEntry("", {
        source: deferral.source,
        ...deferral.recorded,
        finding: deferral.finding,
        reason: deferral.reason,
      }).body,
    );
    const result = await fileDeferred(forge, f.tracker, deferral.pr, {
      label: "pr-followup",
      facets: null,
      reviewVocabulary: { categories: ["security"] },
    });
    expect(result.forPerson).toMatchObject([
      { why: expect.stringContaining("review.taxonomy.categories") },
    ]);
    expect(f.created).toHaveLength(0);
    expect(forge.writes).toBe(0);
  });

  test("fallback retry repairs an issue created before its related link failed", async () => {
    const f = fixture("github");
    const relate = f.tracker.relate;
    let fail = true;
    f.tracker.relate = async (...args) => {
      if (fail) {
        fail = false;
        throw new JigError("test", "temporary relation failure");
      }
      return relate(...args);
    };
    const forge = fakeForge(
      withDeferredEntry("Refs SRC-1", {
        source: `${PR_URL}#discussion_r1`,
        type: "bug",
        severity: "high",
        category: "correctness",
        finding: "A finding",
        reason: "later",
      }).body,
    );
    expect(
      (
        await fileDeferred(forge, f.tracker, "42", {
          label: "pr-followup",
          facets: null,
        })
      ).why,
    ).toContain("temporary relation failure");
    const retry = await fileDeferred(forge, f.tracker, "42", {
      label: "pr-followup",
      facets: null,
    });
    expect(retry.why).toBeNull();
    expect(f.created).toHaveLength(1);
    expect(f.links).toContainEqual(["NEW-1", "related", "SRC-2"]);
  });

  test("old Linear headings and normalized Markdown links do not duplicate a finding", async () => {
    const f = fixture("linear");
    const input = {
      repo: "example/project",
      pr: "42",
      type: "bug",
      identity: `Deferred finding: ${PR_URL}#discussion_r1`,
      text: "A finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup"],
    };
    const first = await deferToTracker(f.tracker, input);
    const issue = must(f.issues.get(first.identifier));
    issue.description = `<!-- defer-batch-key: repo=example/project pr=42 type=bug -->\n\n## Entries\n\n### [${PR_URL}#discussion_r1](<${PR_URL}#discussion_r1>)\n\nA finding\n`;
    const retried = await deferToTracker(f.tracker, input);
    expect(retried.alreadyPresent).toBe(true);
    expect(issue.description.match(/A finding/g)).toHaveLength(1);
    issue.description = issue.description.replace(
      input.identity,
      `Deferred finding: [${PR_URL}#discussion_r1](<${PR_URL}#discussion_r1>)`,
    );
    await deferToTracker(f.tracker, input);
    expect(issue.description.match(/A finding/g)).toHaveLength(1);
  });

  for (const adapter of ["github", "linear", "jira"]) {
    test(`${adapter}: three findings of two types form two backlog issues, with union labels and highest priority`, async () => {
      const f = fixture(adapter);
      const base = {
        repo: "example/project",
        pr: "42",
        type: "bug",
        size: "small",
        originating: "SRC-1",
      };
      const first = await deferToTracker(f.tracker, {
        ...base,
        identity: "one",
        text: "first finding",
        category: "correctness",
        priority: 4,
        labels: ["pr-followup", "area:a"],
      });
      const second = await deferToTracker(f.tracker, {
        ...base,
        identity: "two",
        text: "second finding",
        category: "security",
        priority: 2,
        labels: ["pr-followup", "area:b"],
      });
      await deferToTracker(f.tracker, {
        ...base,
        type: "feature",
        identity: "three",
        text: "third finding",
        category: "usability",
        priority: 3,
        labels: ["pr-followup", "area:c"],
      });
      expect(first.identifier).toBe(second.identifier);
      expect(f.created).toHaveLength(2);
      expect(f.created.every((i) => i.parent === undefined)).toBe(true);
      const batch = must(f.issues.get(first.identifier));
      expect(batch.priority).toBe(2);
      expect(batch.labels).toEqual(["pr-followup", "area:a", "area:b"]);
      expect(batch.description).toContain("correctness, security");
      expect(batch.description).toContain("first finding");
      expect(batch.description).toContain("second finding");
      expect(f.links).toContainEqual([first.identifier, "related", "SRC-1"]);
      expect(f.links).toContainEqual([first.identifier, "related", "SRC-2"]);
      expect(batch.state.type).toBe("backlog");
    });
  }

  for (const originating of ["7", "#7"])
    test(`a GitHub-style origin given as ${originating} is related once under its canonical key`, async () => {
      const f = fixture("github");
      f.issues.set("#7", {
        ...must(f.issues.get("SRC-1")),
        id: "#7",
        identifier: "#7",
        parent: null,
      });
      // The GitHub reader accepts a bare number and reports the issue, and
      // its relations, under the canonical `#N` key.
      const canonical = (key: string) => (/^\d+$/.test(key) ? `#${key}` : key);
      const getIssue = f.tracker.getIssue;
      f.tracker.getIssue = async (key) => getIssue(canonical(key));
      const relate = f.tracker.relate;
      f.tracker.relate = async (key, type, target) =>
        relate(key, type, canonical(target));
      const input = {
        repo: "example/project",
        pr: "42",
        type: "bug",
        identity: "one",
        text: "finding",
        category: "correctness",
        priority: 3,
        labels: ["pr-followup"],
        originating,
      };
      const batch = await deferToTracker(f.tracker, input);
      expect(batch.created).toBe(true);
      await deferToTracker(f.tracker, input);
      expect(f.links).toEqual([[batch.identifier, "related", "#7"]]);
    });

  test("a bare GitHub origin can traverse 100 canonical issues", async () => {
    const f = fixture("github");
    for (let number = 1; number <= 100; number += 1)
      f.issues.set(`#${number}`, {
        ...must(f.issues.get("SRC-1")),
        id: `#${number}`,
        identifier: `#${number}`,
        parent: number === 100 ? null : { identifier: `#${number + 1}` },
        isEpic: number === 100,
      });
    const canonical = (key: string) => (/^\d+$/.test(key) ? `#${key}` : key);
    const getIssue = f.tracker.getIssue;
    f.tracker.getIssue = async (key) => getIssue(canonical(key));
    const input = {
      repo: "example/project",
      pr: "42",
      type: "bug",
      identity: "one",
      text: "finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup"],
      originating: "1",
    };
    const batch = await deferToTracker(f.tracker, input);
    expect(batch.created).toBe(true);
    expect(f.links).toContainEqual([batch.identifier, "related", "#1"]);
  });

  test("retry is idempotent, and a closed batch is never appended to", async () => {
    const f = fixture("github");
    const input = {
      repo: "example/project",
      pr: "42",
      type: "bug",
      identity: "one",
      text: "finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup"],
    };
    const first = await deferToTracker(f.tracker, input);
    await deferToTracker(f.tracker, input);
    expect(f.created).toHaveLength(1);
    expect(
      must(f.issues.get(first.identifier)).description.split("\nfinding\n"),
    ).toHaveLength(2);
    must(f.issues.get(first.identifier)).state.type = "completed";
    await deferToTracker(f.tracker, input);
    expect(f.created).toHaveLength(2);
  });

  test("a mixed-size batch preserves its established required size and records both findings", async () => {
    const f = fixture("github");
    const common = {
      repo: "example/project",
      pr: "42",
      type: "bug",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup"],
    };
    const first = await deferToTracker(f.tracker, {
      ...common,
      identity: "small finding",
      text: "small finding",
      size: "small",
    });
    await deferToTracker(f.tracker, {
      ...common,
      identity: "xs finding",
      text: "xs finding",
      size: "xs",
    });
    const batch = must(f.issues.get(first.identifier));
    expect(batch.size).toBe("small");
    expect(batch.description).toContain("small finding");
    expect(batch.description).toContain("xs finding");
  });

  test("the real GitHub reader recognizes the native Epic type without an epic label", async () => {
    const actual = gitHub(
      () =>
        oneIssue(
          issueNode({
            number: 2,
            issueType: "Epic",
            extra: { subIssues: conn([]) },
          }),
        ),
      { issue_tracker: { labels: { epic_types: ["Epic"] } } },
    ).t;
    const native = await actual.getIssue("#2");
    expect(native?.isEpic).toBe(true);
    const f = fixture("github");
    f.issues.set("SRC-2", must(native));
    const batch = await deferToTracker(f.tracker, {
      repo: "example/project",
      pr: "42",
      type: "bug",
      identity: "one",
      text: "finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup"],
      originating: "SRC-1",
    });
    expect(f.links).toContainEqual([batch.identifier, "related", "#2"]);
  });

  test("a failed backlog transition and partial related links are repaired by the next run", async () => {
    const f = fixture("github");
    const create = f.tracker.createIssue;
    f.tracker.createIssue = async (input) => {
      const made = await create(input);
      must(f.issues.get(made.identifier)).state.type = "unstarted";
      return made;
    };
    const transition = f.tracker.transition;
    let fail = true;
    f.tracker.transition = async (...args) => {
      if (fail) {
        fail = false;
        throw new JigError("test", "temporary transition failure");
      }
      return transition(...args);
    };
    const input = {
      repo: "example/project",
      pr: "42",
      type: "bug",
      identity: "one",
      text: "finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup"],
      originating: "SRC-1",
    };
    await expect(deferToTracker(f.tracker, input)).rejects.toThrow(
      "temporary transition failure",
    );
    const made = await deferToTracker(f.tracker, input);
    expect(f.created).toHaveLength(1);
    expect(must(f.issues.get(made.identifier)).state.type).toBe("backlog");
    expect(f.links).toContainEqual([made.identifier, "related", "SRC-2"]);
  });

  test("a transition that does not persist cannot produce a ready deferral link", async () => {
    const f = fixture("github");
    const create = f.tracker.createIssue;
    f.tracker.createIssue = async (input) => {
      const made = await create(input);
      must(f.issues.get(made.identifier)).state.type = "unstarted";
      return made;
    };
    f.tracker.transition = async () => undefined;
    await expect(
      deferToTracker(f.tracker, {
        repo: "example/project",
        pr: "42",
        type: "bug",
        identity: "one",
        text: "finding",
        category: "correctness",
        priority: 3,
        labels: ["pr-followup"],
      }),
    ).rejects.toThrow("did not retain");
  });

  test("fileDeferred refuses adding a label that exceeds a category max on an existing batch", async () => {
    const f = fixture("github");
    const taxonomy: Taxonomy = {
      types: ["bug"],
      statuses: [],
      groups: [
        {
          id: "repo",
          required: false,
          notRequiredOn: [],
          labels: ["repo:web", "repo:api"],
        },
      ],
      categories: [
        {
          id: "program",
          prefix: "program:",
          labels: ["program:alpha", "program:beta"],
          open: null,
          max: 1,
          recommended: false,
          required: true,
          notRequiredOn: [],
          fieldOnly: false,
          requires: [],
          requiresOneOf: [],
        },
      ],
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const thread = `${PR_URL}#discussion_r2`;
    const first = await deferToTracker(f.tracker, {
      repo: reviewConfig().repo_label ?? "example/project",
      pr: "42",
      type: "bug",
      identity: `Deferred finding: ${PR_URL}#discussion_r1`,
      text: "existing finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup", "program:alpha"],
    });
    const forge = fakeForge(
      withDeferredEntry("", {
        source: thread,
        type: "bug",
        severity: "medium",
        category: "correctness",
        finding: "conflicting finding",
        reason: "later",
      }).body,
    );
    forge.threadPaths = async () => new Map([[thread, "beta/file.ts"]]);
    const catalog = parseCatalog({
      areas: {
        beta: { paths: ["beta/**"], tracker: { labels: ["program:beta"] } },
      },
    });
    const result = await fileDeferred(forge, f.tracker, "42", {
      label: "pr-followup",
      facets: null,
      taxonomy,
      catalog: () => ({ catalog }),
    });
    expect(result.why).toContain(
      "2 labels of category 'program', more than its max 1",
    );
    expect(must(f.issues.get(first.identifier)).labels).toEqual([
      "pr-followup",
      "program:alpha",
    ]);
  });

  test("fileDeferred allows adding a finding that repeats the existing batch's max-1 category label", async () => {
    const f = fixture("github");
    const taxonomy: Taxonomy = {
      types: ["bug"],
      statuses: [],
      groups: [],
      categories: [
        {
          id: "program",
          prefix: "program:",
          labels: ["program:alpha", "program:beta"],
          open: null,
          max: 1,
          recommended: false,
          required: true,
          notRequiredOn: [],
          fieldOnly: false,
          requires: [],
          requiresOneOf: [],
        },
      ],
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const thread = `${PR_URL}#discussion_r2`;
    const first = await deferToTracker(f.tracker, {
      repo: reviewConfig().repo_label ?? "example/project",
      pr: "42",
      type: "bug",
      identity: `Deferred finding: ${PR_URL}#discussion_r1`,
      text: "existing finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup", "program:alpha"],
    });
    const forge = fakeForge(
      withDeferredEntry("", {
        source: thread,
        type: "bug",
        severity: "medium",
        category: "correctness",
        finding: "matching finding",
        reason: "later",
      }).body,
    );
    forge.threadPaths = async () => new Map([[thread, "alpha/file.ts"]]);
    const catalog = parseCatalog({
      areas: {
        alpha: { paths: ["alpha/**"], tracker: { labels: ["program:alpha"] } },
      },
    });
    const result = await fileDeferred(forge, f.tracker, "42", {
      label: "pr-followup",
      facets: null,
      taxonomy,
      catalog: () => ({ catalog }),
    });
    expect(result.forPerson).toEqual([]);
    expect(result.why).toBeNull();
    expect(must(f.issues.get(first.identifier)).labels).toEqual([
      "pr-followup",
      "program:alpha",
    ]);
  });

  test("fileDeferred still refuses adding a conflicting group label on an existing batch", async () => {
    const f = fixture("github");
    const taxonomy: Taxonomy = {
      types: ["bug"],
      statuses: [],
      groups: [
        {
          id: "repo",
          required: true,
          notRequiredOn: [],
          labels: ["repo:web", "repo:api"],
        },
      ],
      categories: [],
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const thread = `${PR_URL}#discussion_r2`;
    const first = await deferToTracker(f.tracker, {
      repo: reviewConfig().repo_label ?? "example/project",
      pr: "42",
      type: "bug",
      identity: `Deferred finding: ${PR_URL}#discussion_r1`,
      text: "existing finding",
      category: "correctness",
      priority: 3,
      labels: ["pr-followup", "repo:web"],
    });
    const forge = fakeForge(
      withDeferredEntry("", {
        source: thread,
        type: "bug",
        severity: "medium",
        category: "correctness",
        finding: "conflicting group finding",
        reason: "later",
      }).body,
    );
    forge.threadPaths = async () => new Map([[thread, "api/file.ts"]]);
    const catalog = parseCatalog({
      areas: {
        api: { paths: ["api/**"], tracker: { labels: ["repo:api"] } },
      },
    });
    const result = await fileDeferred(forge, f.tracker, "42", {
      label: "pr-followup",
      facets: null,
      taxonomy,
      catalog: () => ({ catalog }),
    });
    expect(result.why).toContain(
      "more than one label of group 'repo': repo:web, repo:api (pick one)",
    );
    expect(must(f.issues.get(first.identifier)).labels).toEqual([
      "pr-followup",
      "repo:web",
    ]);
  });
});
