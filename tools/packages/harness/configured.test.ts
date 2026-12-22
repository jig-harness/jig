// What a checkout says a local run will write to, beside what its arguments
// name: its remotes as git resolves them, the repository gh was told to use,
// and the repositories its Jig configuration names. What names no repository
// that can be proven refuses.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../../plugin/artifact.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import {
  configuredTargets,
  readConfiguration,
} from "../../../packages/harness/src/local/configured.ts";
import { runTargets } from "../../../packages/harness/src/local/run-targets.ts";
import { TOOLS } from "../../../packages/harness/src/tools.ts";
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
    expect(forgeRemotes({ program: GIT, env: process.env }, dir)).toEqual({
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
    expect(forgeRemotes({ program: GIT, env: process.env }, dir)).toEqual({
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
      "settings git reads on some branches only",
      [
        remote("origin", "https://github.com/acme/app.git"),
        setting("includeIf.onbranch:feature/**.path", "/tmp/feature.inc"),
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
    expect(
      forgeRemotes({ program: GIT, env: process.env }, checkout(...commands)),
    ).toMatchObject({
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
    const read = readConfiguration(dir, { JIG_HOME: join(dir, "person") });
    return read.ok ? configuredTargets(read.value) : read;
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
      "a board, even one of a proven owner",
      "issue_tracker:\n  github:\n    project: https://github.com/orgs/Acme/projects/4\n",
      "names a board",
    ],
    [
      "a repository written as a list",
      "issue_tracker:\n  github:\n    repository: [acme/issues]\n",
      "issue_tracker.github.repository names no repository",
    ],
    ["a file that cannot be read", "a: [", "cannot be read"],
    [
      "a tracker that is no mapping",
      "issue_tracker: github\n",
      "is not a mapping",
    ],
    [
      "a reflection store that is no mapping",
      "reflection:\n  store: github\n  github: acme/lessons\n",
      "reflection.github is not a mapping",
    ],
  ])("refuses for %s", (_, config, reason) => {
    expect(targets(config)).toMatchObject({
      ok: false,
      code: "authority-unverified",
      reason: expect.stringContaining(reason),
    });
  });
});

describe("a whole run", () => {
  const asked = (
    cwd: string,
    args: string[] = [],
    env: Record<string, string> = {},
  ) => {
    const run = runTargets({
      git: GIT,
      settings: TOOLS["claude-code"].settings,
      workflow: "do-item",
      args,
      cwd,
      env: { HOME: join(cwd, "home"), JIG_HOME: join(cwd, "person"), ...env },
    });
    return run.ok ? { ok: true as const, value: run.value.targets } : run;
  };
  const write = (dir: string, path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const app = (): string =>
    checkout(remote("origin", "https://github.com/acme/app.git"));

  test("also writes to the repository a variable names in the checkout's place", () => {
    const other = checkout(remote("origin", "https://github.com/acme/other"));
    write(
      other,
      ".config/jig.yaml",
      "issue_tracker:\n  github:\n    repository: acme/issues\n",
    );
    expect(asked(app(), [], { JIG_CONSUMER_ROOT: other })).toEqual({
      ok: true,
      value: [APP, on("other"), on("issues")],
    });
  });

  test("also writes to the clone the person mapped a named repository to", () => {
    const clone = checkout(
      remote("origin", "https://github.com/acme/other"),
      setting("remote.origin.pushurl", "https://github.com/me/other"),
    );
    const dir = app();
    write(dir, "person/jig.yaml", `clones:\n  acme/other: ${clone}\n`);
    expect(asked(dir, ["acme/other#5"])).toEqual({
      ok: true,
      value: [APP, on("other"), on("other", "me")],
    });
    expect(asked(dir)).toEqual({ ok: true, value: [APP] });
  });

  test("refuses for the main checkout's local settings in a linked worktree", () => {
    const main = app();
    git(main, [
      ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
      ...["commit", "-q", "--allow-empty", "-m", "first"],
    ]);
    const linked = `${main}-linked`;
    git(main, ["worktree", "add", "-q", linked]);
    expect(asked(linked)).toEqual({ ok: true, value: [APP] });
    write(
      main,
      ".claude/settings.local.json",
      JSON.stringify({ env: { GIT_CONFIG_COUNT: "1" } }),
    );
    expect(asked(linked)).toMatchObject({
      ok: false,
      code: "authority-unverified",
    });
  });

  test.each([
    ".claude/settings.json",
    ".claude/settings.local.json",
    "home/.claude/settings.json",
    "home/.claude.json",
    "home/.claude/.config.json",
  ])("refuses when %s can lead the tool elsewhere", (file) => {
    for (const name of [
      "GH_REPO",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_CONFIG_DIR",
      "GIT_CONFIG_COUNT",
      "XDG_CONFIG_HOME",
      "DRIVE_PR_WORKTREE",
      "JIG__ISSUE_TRACKER__GITHUB__REPOSITORY",
    ]) {
      const dir = app();
      write(dir, file, JSON.stringify({ env: { [name]: "acme/managed" } }));
      expect(asked(dir)).toMatchObject({
        ok: false,
        code: "authority-unverified",
        reason: expect.stringContaining(`sets ${name}`),
      });
    }
    const unreadable = app();
    write(unreadable, file, "{");
    expect(asked(unreadable)).toMatchObject({ ok: false });
    const harmless = app();
    write(harmless, file, JSON.stringify({ env: { EDITOR: "vi" } }));
    expect(asked(harmless)).toEqual({ ok: true, value: [APP] });
  });
});
