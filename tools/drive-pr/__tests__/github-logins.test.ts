/**
 * GitHub logins: every reader that checks one directly takes an Enterprise
 * Managed User's login (`<handle>_<shortcode>`, such as `mona_acme`), keeps
 * an App's `[bot]` suffix where it took one, and refuses what no login is.
 * The two readers that ask the forge client run in a subprocess whose `gh`
 * answers with the login under test.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runWithFakeGh } from "../../../lib/test-helpers/run-with-fake-gh.ts";
import {
  GITHUB_LOGIN_SOURCE,
  LEGACY_GITHUB_LOGIN_SOURCE,
  isGithubLogin,
  REVIEWER,
  uniqueLogins,
} from "../../../plugin/shared/forge-logins.ts";
import { userOf } from "../../../plugin/shared/outbound/github-owner.ts";
import { activeUserIn } from "../../../plugin/shared/outbound/github-credential.ts";
import { isPerson } from "../../../packages/harness/src/skills/drive-pr/lib/state/park-frame.ts";
import { loadSchema } from "../../../packages/harness/src/skills/audit/lib/schema.ts";

const EMU = ["mona_acme", "Mona_ACME", "mona-lisa_acme", "a_bcd"];
const BOTS = ["example-bot[bot]", "mona_acme[bot]"];
/** Never a login, wherever a bare one is read. */
const NOT_LOGINS = [
  "",
  " mona_acme",
  "mona_acme ",
  "mona acme",
  "mona\n",
  "@mona_acme",
  "mona/acme",
  "../mona",
  "mona\nacme",
  "mona\u0000acme",
  "_mona",
  "-mona",
  "mona.acme",
  "a".repeat(40),
  `${"a".repeat(39)}_acme`,
  `${"a".repeat(34)}_acme1`,
  "mona-",
  "mona-_acme",
  "mona--lisa",
  "mona--lisa_acme",
  "mona[bot]x",
  "mona__acme",
  "mona_",
  "mona_ab",
  "mona_acme_inc",
  "mona_acmeacme1",
  "a_b",
];

describe("isGithubLogin", () => {
  test("takes logins, Enterprise Managed Users' included", () => {
    for (const login of [
      "mona",
      "A1",
      "a".repeat(39),
      `${"a".repeat(34)}_acme`,
      "mona-lisa-x",
      ...EMU,
    ])
      expect(isGithubLogin(login)).toBe(true);
  });

  test("takes the [bot] suffix only where asked", () => {
    for (const login of BOTS) {
      expect(isGithubLogin(login)).toBe(false);
      expect(isGithubLogin(login, { bot: true })).toBe(true);
    }
  });

  test("refuses what no login is, and what is not text", () => {
    for (const value of [...NOT_LOGINS, undefined, null, 7])
      expect(isGithubLogin(value, { bot: true })).toBe(false);
  });

  test("compares without case", () => {
    expect(uniqueLogins(["mona_acme", "MONA_ACME", "other"])).toEqual([
      "mona_acme",
      "other",
    ]);
  });
});

test("forge-issued legacy identities remain readable without widening configured values", () => {
  for (const login of ["mona-", "mona--lisa", "mona-[bot]"]) {
    expect(isGithubLogin(login, { bot: true })).toBe(false);
    expect(isGithubLogin(login, { bot: true, legacy: true })).toBe(true);
  }
  expect(LEGACY_GITHUB_LOGIN_SOURCE).not.toEqual(GITHUB_LOGIN_SOURCE);
});

test("REVIEWER takes a login with or without @, and org/team", () => {
  for (const r of [
    "mona_acme",
    "@mona_acme",
    "@example-org/team-name",
    "example-org/team_name",
  ])
    expect(REVIEWER.test(r)).toBe(true);
  for (const r of [
    "",
    "@",
    "mona acme",
    "@@mona",
    "a/b/c",
    "_mona",
    "mona_acme/team-name",
    "example-org-/team",
    "example--org/team",
    `${"a".repeat(40)}/team`,
    "mona__acme",
    "a".repeat(40),
    `@${"a".repeat(39)}_acme`,
    "mona-",
    "mona--lisa_acme",
  ])
    expect(REVIEWER.test(r)).toBe(false);
});

test("userOf reads an Enterprise Managed User and a bot from GET /user", () => {
  for (const login of [...EMU, ...BOTS])
    expect(userOf(JSON.stringify({ id: 1, login }))).toEqual({ id: 1, login });
  for (const login of NOT_LOGINS.filter(
    (login) => !isGithubLogin(login, { bot: true, legacy: true }),
  ))
    expect(userOf(JSON.stringify({ id: 1, login }))).toBeNull();
  for (const login of ["mona-", "mona--lisa"])
    expect(userOf(JSON.stringify({ id: 1, login }))).toEqual({ id: 1, login });
});

test("activeUserIn reads an Enterprise Managed User from hosts.yml", () => {
  const hosts = (user: string) =>
    `github.com:\n    git_protocol: https\n    user: ${user}\n`;
  expect(activeUserIn(hosts("mona_acme"), "github.com")).toBe("mona_acme");
  expect(activeUserIn(hosts('"mona_acme"'), "github.com")).toBe("mona_acme");
  for (const user of ["_mona", "mona/acme", "example-bot[bot]", "@mona"])
    expect(activeUserIn(hosts(user), "github.com")).toBeNull();
});

test("isPerson takes an Enterprise Managed User and a bot as a parked person", () => {
  for (const login of [...EMU, ...BOTS]) expect(isPerson(login)).toBe(true);
  for (const value of NOT_LOGINS) expect(isPerson(value)).toBe(false);
});

test("the audit schema's dispatch.person spells out the shared login pattern", () => {
  const pattern = loadSchema().fields.find(
    (f) => f.path === "dispatch.person",
  )?.pattern;
  expect(pattern).toBe(
    String.raw`^${GITHUB_LOGIN_SOURCE}(?:\[bot\])?(?![\s\S])`,
  );
  const login = new RegExp(pattern ?? "$^");
  for (const value of [...EMU, ...BOTS]) expect(login.test(value)).toBe(true);
  for (const value of NOT_LOGINS) expect(login.test(value)).toBe(false);
});

describe("the ledger reader that asks the forge client", () => {
  const LEDGER_FORGE = join(
    import.meta.dir,
    "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-forge.ts",
  );
  const LEDGER = join(
    import.meta.dir,
    "../../../plugin/shared/outbound/ledger.ts",
  );
  const GITHUB_BUDGET = join(
    import.meta.dir,
    "../../../plugin/shared/outbound/github-budget.ts",
  );

  /** What `gh api user` answers, `-i` (headers first) or `--jq .login`. */
  const gh = (login: string) => `#!/usr/bin/env bun
const login = ${JSON.stringify(login)};
const args = process.argv.slice(2);
if (args.includes("--jq")) console.log(login);
else process.stdout.write("HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" + JSON.stringify({ login, id: 1 }));
`;

  async function read(
    login: string,
    opts: { budget?: "on" | "off"; reuse?: boolean } = {},
  ): Promise<unknown> {
    const dir = mkdtempSync(join(tmpdir(), "jig-github-login-"));
    try {
      const result = await runWithFakeGh({
        dir,
        unset: [
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "GH_HOST",
          "GH_REPO",
          "JIG_FORGE_BUDGET",
          "JIG_GITHUB_INSTALLATION_ID",
        ],
        gh: gh(login),
        code: `process.env.JIG_GH_CACHE = "off";
process.env.JIG_FORGE_BUDGET = ${JSON.stringify(opts.budget ?? "off")};
const { setDefaultLedgerPath } = await import(${JSON.stringify(LEDGER)});
setDefaultLedgerPath(${JSON.stringify(join(dir, "budget.sqlite"))});
${opts.reuse === true ? `const { reuseForgeIdentity } = await import(${JSON.stringify(GITHUB_BUDGET)});\nreuseForgeIdentity();` : ""}
const ledger = await import(${JSON.stringify(LEDGER_FORGE)});
console.log(JSON.stringify({ read: await ledger.readLogin(), resolved: await ledger.resolveLogin() }));`,
      });
      expectSpawnExit(result, 0);
      return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("resolveLogin takes an Enterprise Managed User and a bot", async () => {
    for (const login of ["mona_acme", "example-bot[bot]"])
      expect(await read(login)).toEqual({
        read: { ok: true, value: login },
        resolved: login,
      });
  });

  test("resolveLogin refuses a login that is malformed", async () => {
    for (const login of ["_mona", "mona/acme"])
      expect(await read(login)).toEqual({
        read: {
          ok: false,
          failure: { code: "malformed", reason: "the answer names no login" },
        },
        resolved: null,
      });
  });

  test("the governed reader takes an Enterprise Managed User", async () => {
    expect(await read("mona_acme", { budget: "on", reuse: true })).toEqual({
      read: { ok: true, value: "mona_acme" },
      resolved: "mona_acme",
    });
  });

  test("the governed reader maps an invalid login to malformed", async () => {
    expect(await read("_mona", { budget: "on", reuse: true })).toEqual({
      read: {
        ok: false,
        failure: {
          code: "malformed",
          reason: "GET /user answered with no user",
        },
      },
      resolved: null,
    });
  });
});

describe("callers of the shared direct login read", () => {
  const LEDGER_FORGE = join(
    import.meta.dir,
    "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-forge.ts",
  );
  const GITHUB_BUDGET = join(
    import.meta.dir,
    "../../../plugin/shared/outbound/github-budget.ts",
  );

  /** A `gh api user` that marks it started, waits, then answers with `login`. */
  const slowGh = (login: string, delayMs: number, marker: string) =>
    `#!/usr/bin/env bun
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(marker)}, "");
await Bun.sleep(${delayMs});
console.log(${JSON.stringify(login)});
`;

  async function run(
    delayMs: number,
    code: (marker: string) => string,
  ): Promise<unknown> {
    const dir = mkdtempSync(join(tmpdir(), "jig-github-login-"));
    try {
      const marker = join(dir, "started");
      const result = await runWithFakeGh({
        dir,
        unset: [
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "GH_HOST",
          "GH_REPO",
          "JIG_FORGE_BUDGET",
          "JIG_GITHUB_INSTALLATION_ID",
        ],
        gh: slowGh("mona_acme", delayMs, marker),
        code: `process.env.JIG_GH_CACHE = "off";
process.env.JIG_FORGE_BUDGET = "off";
const { existsSync } = require("node:fs");
const { reuseForgeIdentity } = await import(${JSON.stringify(GITHUB_BUDGET)});
reuseForgeIdentity();
const ledger = await import(${JSON.stringify(LEDGER_FORGE)});
const wait = async (path) => {
  const until = Date.now() + 5000;
  while (!existsSync(path) && Date.now() < until) await Bun.sleep(10);
  if (!existsSync(path)) throw new Error("the slow gh never started");
};
${code(JSON.stringify(marker))}`,
      });
      expectSpawnExit(result, 0);
      return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a later caller's deadline bounds its wait", async () => {
    const out = (await run(
      1200,
      (marker) => `const first = ledger.readLogin(5);
await wait(${marker});
const began = Date.now();
const second = await ledger.readLogin(0.2);
const waited = Date.now() - began;
console.log(JSON.stringify({ second, waited, first: await first }));`,
    )) as {
      second: { ok: boolean };
      waited: number;
      first: unknown;
    };
    expect(out.second).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    expect(out.waited).toBeLessThan(800);
    expect(out.first).toEqual({ ok: true, value: "mona_acme" });
  });

  test("one caller's abort does not fail the shared read for another", async () => {
    const out = await run(
      400,
      (marker) => `const controller = new AbortController();
const first = ledger.readLogin(5, controller.signal);
const second = ledger.readLogin(5);
await wait(${marker});
controller.abort();
console.log(
  JSON.stringify({ first: await first, second: await second }),
);`,
    );
    expect(out).toMatchObject({
      first: { ok: false, failure: { code: "unreadable" } },
      second: { ok: true, value: "mona_acme" },
    });
  });
});
