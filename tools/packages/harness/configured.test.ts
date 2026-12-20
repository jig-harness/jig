// What a checkout says a local run will write to, beside what its arguments
// name: its remotes as git resolves them, the repository gh was told to use,
// and the repositories its Jig configuration names. What names no repository
// that can be proven refuses.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../plugin/artifact.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { configuredTargets } from "../../../packages/harness/src/local/configured.ts";
import { forgeRemotes } from "../../../packages/harness/src/local/remotes.ts";

const GIT = unshimmedGit() ?? "git";
const APP = { host: "github.com", owner: "acme", name: "app" };
const on = (name: string, owner = "acme", host = "github.com") => ({
  host,
  owner,
  name,
});

let scratch: string;
let made = 0;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "jig-targets-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A checkout after these git commands. */
function checkout(...commands: string[][]): string {
  const dir = join(scratch, `checkout-${made++}`);
  mkdirSync(dir);
  git(dir, ["init", "-q"]);
  for (const args of commands) git(dir, args);
  return dir;
}

const remote = (name: string, address: string): string[] => [
  "remote",
  "add",
  name,
  address,
];
const setting = (name: string, value: string): string[] => [
  "config",
  name,
  value,
];

describe("the checkout's remotes", () => {
  test("are the fetch and push addresses of every remote, however they are written", () => {
    const dir = checkout(
      remote("origin", "git@github.com:acme/app.git"),
      ["remote", "set-url", "--push", "origin", "https://github.com/me/app"],
      remote("upstream", "ssh://git@github.com:22/acme/Upstream.git"),
      setting("url.https://github.com/.insteadOf", "gh:"),
      remote("short", "gh:acme/short"),
    );
    expect(forgeRemotes(GIT, dir)).toEqual({
      ok: true,
      value: [APP, on("app", "me"), on("short"), on("Upstream")],
    });
  });

  test("with what a branch names by address, and what gh was told to use", () => {
    const dir = checkout(
      remote("origin", "https://github.com/acme/app.git"),
      setting("branch.topic.pushRemote", "https://github.com/acme/direct.git"),
      setting("remote.origin.gh-resolved", "acme/base"),
    );
    expect(forgeRemotes(GIT, dir)).toEqual({
      ok: true,
      value: [APP, on("direct"), on("base")],
    });
  });

  test.each<[string, string[][]]>([
    ["no remote", []],
    ["a remote that is a folder", [remote("origin", "/srv/app.git")]],
    [
      "a branch's address that git may rewrite for a push",
      [
        remote("origin", "https://github.com/acme/app.git"),
        setting("branch.topic.remote", "https://github.com/acme/direct.git"),
        setting("url.https://github.com/other/.pushInsteadOf", "x:"),
      ],
    ],
    [
      "a gh setting that names no repository",
      [
        remote("origin", "https://github.com/acme/app.git"),
        setting("remote.origin.gh-resolved", "a/b/c/d"),
      ],
    ],
  ])("refuse with %s", (_, commands) => {
    expect(forgeRemotes(GIT, checkout(...commands))).toMatchObject({
      ok: false,
      code: "authority-unverified",
    });
  });
});

describe("the repositories the configuration names", () => {
  /** What `config` adds to a checkout of `APP`; the person's own layer is an empty folder. */
  const targets = (config: string | null) => {
    const dir = checkout();
    if (config !== null) {
      mkdirSync(join(dir, ".config"));
      writeFileSync(join(dir, ".config", "jig.yaml"), config);
    }
    return configuredTargets(dir, [APP], { JIG_HOME: join(dir, "person") });
  };

  test.each<[string, string | null, unknown[]]>([
    ["none without a configuration", null, []],
    ["none when it names none", "issue_tracker:\n  adapter: github\n", []],
    [
      "the one its issues are in",
      "issue_tracker:\n  github:\n    repository: acme/issues\n",
      [on("issues")],
    ],
    [
      "the one reflections are kept in",
      "reflection:\n  store: github\n  github:\n    repository: acme/lessons\n",
      [on("lessons")],
    ],
    [
      "none for reflections that stay on the machine",
      "reflection:\n  store: filesystem\n  github:\n    repository: acme/lessons\n",
      [],
    ],
    [
      "none for a board of an owner that is proven anyway",
      "issue_tracker:\n  github:\n    project: https://github.com/orgs/Acme/projects/4\n",
      [],
    ],
  ])("%s", (_, config, value) => {
    expect(targets(config)).toEqual({ ok: true, value } as never);
  });

  test.each<[string, string, string]>([
    [
      "a tracker no proof exists for",
      "issue_tracker:\n  adapter: linear\n  team: APP\n",
      "is not GitHub Issues",
    ],
    [
      "a repository that is none",
      "issue_tracker:\n  github:\n    repository: issues\n",
      "issue_tracker.github.repository names no repository",
    ],
    [
      "a board of another owner",
      "issue_tracker:\n  github:\n    project: https://github.com/orgs/other/projects/4\n",
      "a board of an owner none of whose repositories",
    ],
    ["a file that cannot be read", "a: [", "cannot be read"],
  ])("refuses for %s", (_, config, reason) => {
    expect(targets(config)).toMatchObject({
      ok: false,
      code: "authority-unverified",
      reason: expect.stringContaining(reason),
    });
  });
});
