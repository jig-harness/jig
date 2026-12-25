/**
 * Which remote a claim and `tracker start` take their policy from, and what
 * a refusal says: its cause and the value seen, so the person is not told to
 * do what they already did.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedPolicyRemote } from "../../../../packages/harness/src/shared/pickup/policy-remote.ts";
import { git } from "../git-fixture.ts";

const KEY = "jig.policyRemote";
const URL = "https://github.com/acme/app.git";
const FORK = "https://github.com/someone/app.git";
const ORIGIN = ["remote", "add", "origin", URL];
const TWO_REMOTES = [ORIGIN, ["remote", "add", "fork", FORK]];
/** A remote whose name is an address with a password, which only a direct configuration write makes. */
const SECRET_NAMED = [
  "config",
  "--local",
  "remote.https://me:hunter2@example.com/app.git.url",
  URL,
];
const ADVICE = `set ${KEY} in the clone's local Git configuration to the trusted remote's name`;

/** The function reads the clone's own file only, so the key is written there. */
const key = (value: string) => ["config", "--local", "--add", KEY, value];

let scratch: string;
let clones = 0;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "jig-policy-remote-"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function clone(commands: readonly string[][]): string {
  const root = join(scratch, `clone-${++clones}`);
  mkdirSync(root);
  git(root, ["init", "-q"]);
  for (const command of commands) git(root, command);
  return root;
}

describe("the trusted policy remote", () => {
  test("is the default name without a URL where there is no clone", async () => {
    const root = join(scratch, "no-clone");
    mkdirSync(root);
    expect(await trustedPolicyRemote(root)).toEqual({
      ok: true,
      value: { name: "origin", url: null },
    });
  });

  const accepted: [string, string[][], { name: string; url: string | null }][] =
    [
      ["no remotes and no key", [], { name: "origin", url: null }],
      [
        "one remote and no key",
        [["remote", "add", "upstream", URL]],
        { name: "upstream", url: URL },
      ],
      [
        "several remotes and a key naming one",
        [...TWO_REMOTES, key("fork")],
        { name: "fork", url: FORK },
      ],
      [
        // Git answers the remote's own name as its address then.
        "a remote without a URL",
        [["config", "--local", "remote.bare.fetch", "+refs/*:refs/*"]],
        { name: "bare", url: "bare" },
      ],
      [
        "a key set again to nothing",
        [...TWO_REMOTES, key("origin"), key("")],
        { name: "origin", url: URL },
      ],
    ];
  test.each(accepted)("accepts %s", async (_, commands, value) => {
    expect(await trustedPolicyRemote(clone(commands))).toEqual({
      ok: true,
      value,
    });
  });

  const refused: [string, string[][], string][] = [
    ["several remotes and no key", TWO_REMOTES, ADVICE],
    [
      "a key set twice, both naming a remote",
      [...TWO_REMOTES, key("origin"), key("fork")],
      `${KEY} is set 2 times in the clone's local Git configuration ("origin", "fork"); keep one`,
    ],
    [
      "a key set twice to the same remote",
      [ORIGIN, key("origin"), key("origin")],
      `${KEY} is set 2 times in the clone's local Git configuration ("origin", "origin"); keep one`,
    ],
    [
      "a key naming a missing remote",
      [...TWO_REMOTES, key("x")],
      `${KEY} names "x", which is not a remote of this clone (remotes: fork, origin)`,
    ],
    [
      "a key in a clone without remotes",
      [key("origin")],
      `${KEY} names "origin", which is not a remote of this clone (remotes: none)`,
    ],
    [
      "an empty key",
      [ORIGIN, key("")],
      `${KEY} names "", which is not a remote of this clone (remotes: origin)`,
    ],
    [
      "one value that holds a line break",
      [...TWO_REMOTES, key("origin\nfork")],
      `${KEY} names "origin\\nfork", which is not a remote of this clone (remotes: fork, origin)`,
    ],
    [
      "a remote's address with a password in place of its name",
      [ORIGIN, key("https://me:hunter2@example.com/app.git")],
      `${KEY} names "https://…", which is not a remote of this clone (remotes: origin)`,
    ],
    [
      "a remote's address with a token in its query",
      [ORIGIN, key("https://example.com/app.git?access_token=hunter2")],
      `${KEY} names "https://…", which is not a remote of this clone (remotes: origin)`,
    ],
    [
      "a remote's short address with a password in place of its name",
      [ORIGIN, key("me:hunter2@example.com:app.git")],
      `${KEY} names "…@example.com:app.git", which is not a remote of this clone (remotes: origin)`,
    ],
    [
      // Git lists a remote configured under any name, an address too.
      "a key naming no remote beside a remote named by an address with a password",
      [ORIGIN, SECRET_NAMED, key("x")],
      `${KEY} names "x", which is not a remote of this clone (remotes: https://…, origin)`,
    ],
    [
      "a token in place of the remote's name",
      [ORIGIN, key(`ghp_${"a1B2".repeat(9)}`)],
      `${KEY} names "[redacted]", which is not a remote of this clone (remotes: origin)`,
    ],
    [
      "a key starting with a dash",
      [ORIGIN, key("--upload-pack=x")],
      `${KEY} must not start with "-" (it is "--upload-pack=x")`,
    ],
    [
      "a remote whose URL is rewritten to nothing",
      [ORIGIN, ["config", "--local", "url..insteadOf", URL]],
      `the policy remote origin has no readable URL; repair it, or set ${KEY} to another remote's name`,
    ],
    [
      "a remote named by an address with a password whose URL is rewritten to nothing",
      [SECRET_NAMED, ["config", "--local", "url..insteadOf", URL]],
      `the policy remote https://… has no readable URL; repair it, or set ${KEY} to another remote's name`,
    ],
    [
      "a Git configuration that cannot be read",
      [ORIGIN, ["config", "--local", "core.repositoryFormatVersion", "99"]],
      `the clone's policy remote could not be read (${KEY} and the list of remotes)`,
    ],
  ];
  test.each(refused)(
    "refuses %s, naming the cause",
    async (_, commands, reason) => {
      expect(reason).toContain(KEY);
      expect(await trustedPolicyRemote(clone(commands))).toEqual({
        ok: false,
        failure: { code: "unreadable", reason },
      });
    },
  );
});
