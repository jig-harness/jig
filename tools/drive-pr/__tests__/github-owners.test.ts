/**
 * Repository owners: an Enterprise Managed User owns repositories in their
 * own namespace on GitHub.com (`mona_acme/tools`), so every place Jig reads
 * an owner out of a repository's name takes the managed login's short code,
 * while an organization's name, which never holds an underscore, stays
 * without one, and what no owner is stays refused.
 */
import { describe, expect, it } from "bun:test";
import { parseAddress } from "../../../plugin/shared/address.ts";
import {
  GITHUB_OWNER_SOURCE,
  isGithubRepositorySlug,
} from "../../../plugin/shared/forge-logins.ts";
import { parseTrackerConfig } from "../../../plugin/shared/tracker/config.ts";
import {
  parseRef,
  repoFromRemote,
} from "../../../plugin/shared/tracker/github/refs.ts";
import { parseReflection } from "../../../packages/harness/src/shared/reflection/settings.ts";
import { loadSchema } from "../../../packages/harness/src/skills/audit/lib/schema.ts";

const HOME = { owner: "acme", name: "app" };
/** The longest owner GitHub.com allows, short code included: 39 characters. */
const LONGEST = `${"m".repeat(34)}_acme`;
const MANAGED = ["mona_acme", "Mona_ACME", "mona-lisa_acme", "a_bcd", LONGEST];
/** Never an owner: a doubled or leading underscore, a short code too short or too long, two short codes, a leading hyphen, 40 characters with or without a short code. */
const NOT_OWNERS = [
  "mona__acme",
  "_acme",
  "mona_",
  "mona_ac",
  "mona_abcdefghi",
  "mona_acme_corp",
  "-mona",
  `${"m".repeat(35)}_acme`,
  `${"m".repeat(39)}_acme`,
  "m".repeat(40),
];

describe("an Enterprise Managed User in a repository-owner position", () => {
  it("reads as a repository slug, and what no owner is does not", () => {
    for (const owner of MANAGED)
      expect(isGithubRepositorySlug(`${owner}/tools`)).toBe(true);
    for (const slug of ["jig-harness/jig", "acme/my.repo_2", "old--name/x"])
      expect(isGithubRepositorySlug(slug)).toBe(true);
    for (const owner of NOT_OWNERS)
      expect(isGithubRepositorySlug(`${owner}/tools`)).toBe(false);
    for (const slug of ["mona_acme", "mona_acme/", "a/b/c", "mona_acme/x y"])
      expect(isGithubRepositorySlug(slug)).toBe(false);
  });

  it("names the repository of an address", () => {
    for (const owner of MANAGED)
      expect(parseAddress(`drive@${owner}/tools#12`)).toEqual({
        ok: true,
        value: { station: "drive", repo: `${owner}/tools`, key: "12" },
      });
    for (const owner of NOT_OWNERS)
      expect(parseAddress(`drive@${owner}/tools#12`)).toMatchObject({
        ok: false,
        failure: { code: "malformed" },
      });
  });

  it("is the GitHub tracker's repository", () => {
    for (const owner of MANAGED)
      expect(
        parseTrackerConfig({
          issue_tracker: { github: { repository: `${owner}/tools` } },
        }).github.repository,
      ).toBe(`${owner}/tools`);
    for (const owner of NOT_OWNERS)
      expect(() =>
        parseTrackerConfig({
          issue_tracker: { github: { repository: `${owner}/tools` } },
        }),
      ).toThrow("issue_tracker.github.repository must be owner/name");
  });

  it("owns a user's board, and an organization's board takes no short code", () => {
    const board = (project: string) =>
      parseTrackerConfig({
        issue_tracker: { github: { states_from: "project", project } },
      }).github.project;
    expect(board("https://github.com/users/mona_acme/projects/3")).toEqual({
      url: "https://github.com/users/mona_acme/projects/3",
      ownerType: "user",
      owner: "mona_acme",
      number: 3,
    });
    for (const project of [
      "https://github.com/orgs/mona_acme/projects/3",
      "https://github.com/users/mona__acme/projects/3",
    ])
      expect(() => board(project)).toThrow("board's web address");
  });

  it("qualifies an issue key and its web address", () => {
    for (const owner of MANAGED) {
      const ref = { owner, name: "tools", number: 7 };
      expect(parseRef(`${owner}/tools#7`, HOME)).toEqual(ref);
      expect(
        parseRef(`https://github.com/${owner}/tools/issues/7`, HOME),
      ).toEqual(ref);
    }
    for (const owner of NOT_OWNERS)
      expect(parseRef(`${owner}/tools#7`, HOME)).toBeNull();
  });

  it("is the repository a GitHub remote points to", () => {
    for (const url of [
      "git@github.com:mona_acme/tools.git",
      "ssh://git@github.com/mona_acme/tools",
      "https://github.com/mona_acme/tools.git",
      "https://token@github.com/mona_acme/tools/",
    ])
      expect(repoFromRemote(url)).toEqual({
        owner: "mona_acme",
        name: "tools",
      });
    expect(repoFromRemote("git@github.com:mona__acme/tools.git")).toBeNull();
  });

  it("holds the reflection store's issues", () => {
    for (const owner of MANAGED)
      expect(
        parseReflection(
          { store: "github", github: { repository: `${owner}/tools` } },
          "/repo",
        ),
      ).toMatchObject({ githubRepository: `${owner}/tools` });
    for (const owner of NOT_OWNERS)
      expect(() =>
        parseReflection(
          { store: "github", github: { repository: `${owner}/tools` } },
          "/repo",
        ),
      ).toThrow("reflection.github.repository");
    // The setting kept a login's single inner hyphens before managed users;
    // only the short code is new, so a legacy hyphen form stays refused.
    for (const owner of ["old--name", "name-", "old--name_acme"])
      expect(() =>
        parseReflection(
          { store: "github", github: { repository: `${owner}/tools` } },
          "/repo",
        ),
      ).toThrow("reflection.github.repository");
  });

  it("fits the audit schema's repository and board patterns", () => {
    const pattern = (path: string) =>
      new RegExp(
        loadSchema().fields.find((f) => f.path === path)?.pattern ?? "$^",
      );
    for (const path of [
      "issue_tracker.github.repository",
      "reflection.github.repository",
      "issue_tracker.github.project",
    ])
      expect(pattern(path).source).toContain(GITHUB_OWNER_SOURCE);
    for (const path of [
      "issue_tracker.github.repository",
      "reflection.github.repository",
    ]) {
      const slug = pattern(path);
      for (const owner of MANAGED)
        expect(slug.test(`${owner}/tools`)).toBe(true);
      for (const owner of NOT_OWNERS)
        expect(slug.test(`${owner}/tools`)).toBe(false);
    }
    const board = pattern("issue_tracker.github.project");
    for (const owner of MANAGED)
      expect(board.test(`https://github.com/users/${owner}/projects/3`)).toBe(
        true,
      );
    expect(board.test("https://github.com/orgs/acme/projects/3")).toBe(true);
    for (const url of [
      "https://github.com/orgs/mona_acme/projects/3",
      "https://github.com/users/mona__acme/projects/3",
    ])
      expect(board.test(url)).toBe(false);
  });
});
