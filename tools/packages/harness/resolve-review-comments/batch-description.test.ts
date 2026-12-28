/**
 * batch-description.test.ts — the batch KEY and TITLE in
 * lib/batch-description.ts: the description marker a round finds a batch by,
 * where in a description it counts, and the shape its components must have.
 */

import { describe, expect, it } from "bun:test";
import {
  batchKeyMarker,
  batchTitle,
  hasBatchKey,
  isSafeKeyComponent,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/batch-description.ts";

describe("batchTitle — the SEED title, no longer the key", () => {
  it("renders the protocol title and carries no key", () => {
    expect(batchTitle("123", "chore")).toBe("PR #123 chore review follow-ups");
    expect(batchTitle("123", "chore")).not.toContain("defer-batch-key");
  });
});

describe("batchKeyMarker / hasBatchKey", () => {
  const key = (repo: string, pr: string, type: string) =>
    `${batchKeyMarker(repo, pr, type)}\n\n## Entries`;

  it("renders the documented marker, carrying repo, PR and Type", () => {
    expect(batchKeyMarker("project", "4374", "bug")).toBe(
      "<!-- defer-batch-key: repo=project pr=4374 type=bug -->",
    );
  });

  it("matches the marker its own key writes", () => {
    expect(
      hasBatchKey(key("project", "123", "chore"), "project", "123", "chore"),
    ).toBe(true);
  });

  // Each row must NOT read as this batch's key. The repo row is why the
  // repository is in the key at all: consumers share one tracker workspace,
  // so another consumer's PR #123 chore batch was titled identically and only
  // a Repo-LABEL check stood between it and this run's append.
  it.each([
    ["a different Type", key("project", "123", "bug")],
    ["a different repository", key("website", "123", "chore")],
    ["a PR number this one merely prefixes", key("project", "12", "chore")],
    [
      "a case variant of a machine-written marker",
      "<!-- DEFER-BATCH-KEY: REPO=PROJECT PR=123 TYPE=CHORE -->",
    ],
    [
      "a marker that is not a whole line",
      `see ${batchKeyMarker("project", "123", "chore")} for context`,
    ],
    ["an empty description — a wiped batch carries no key", ""],
    [
      "a marker shown in a fenced example",
      `\`\`\`markdown\n${batchKeyMarker("project", "123", "chore")}\n\`\`\``,
    ],
    [
      "a marker in an indented code block",
      `    ${batchKeyMarker("project", "123", "chore")}\n\nprose`,
    ],
    [
      "a marker below the first line",
      `Migration notes.\n\n${batchKeyMarker("project", "123", "chore")}`,
    ],
  ])("does not match %s", (_why, description) => {
    expect(hasBatchKey(description, "project", "123", "chore")).toBe(false);
  });

  it("tolerates leading blank lines, up to three spaces of indentation and trailing whitespace", () => {
    expect(
      hasBatchKey(
        `\n   ${batchKeyMarker("project", "123", "chore")}  \r\n\nprose`,
        "project",
        "123",
        "chore",
      ),
    ).toBe(true);
  });

  it("IGNORES a marker QUOTED inside an entry — only the scaffold counts", () => {
    // Reachable via the server-side `description: { contains }` substring
    // filter: a deferral from a pull request touching defer-batch.ts quotes
    // a marker verbatim.
    const foreign = batchKeyMarker("project", "9999", "bug");
    const sourceUrl =
      "https://github.com/example/project/pull/123#discussion_r1";
    const description = [
      batchKeyMarker("project", "123", "chore"),
      "",
      "## Entries",
      "",
      `### ${sourceUrl}`,
      "",
      `> the key marker is ${foreign}`,
      foreign,
    ].join("\n");

    // Present in the raw text — a bare `includes` would match — yet not this
    // batch's key, while its own key still resolves.
    expect(description).toContain(foreign);
    expect(hasBatchKey(description, "project", "9999", "bug")).toBe(false);
    expect(hasBatchKey(description, "project", "123", "chore")).toBe(true);
  });
});

describe("isSafeKeyComponent", () => {
  // A refusal, not a sanitiser — see the predicate's own doc. Every rejected
  // shape is reachable: the Type and Repo vocabularies are consumer YAML.
  it("accepts the shapes taxonomies use and refuses what breaks the marker", () => {
    for (const ok of [
      "project",
      "bug",
      "agent:meta",
      "codearea:scaffolding",
      "my-repo",
      "repo.v2",
      "a_b",
      "scope/name",
      "team@org",
      "c++",
    ]) {
      expect(isSafeKeyComponent(ok)).toBe(true);
    }
    for (const bad of [
      "", // `repo=` with no value
      "my repo", // runs into the next field
      "a\nb", // defeats the whole-line match
      "a-->b", // closes the comment early
      "<!--x", // opens a nested comment
      "a>b",
      "a=b", // confusable with the key=value separator
      "héllo", // non-ASCII, conservatively out
    ]) {
      expect(isSafeKeyComponent(bad)).toBe(false);
    }
  });
});
