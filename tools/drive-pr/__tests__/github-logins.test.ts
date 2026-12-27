/**
 * GitHub logins: every reader that checks one directly takes an Enterprise
 * Managed User's login (`<handle>_<shortcode>`, such as `mona_acme`), keeps
 * an App's `[bot]` suffix where it took one, and refuses what no login is.
 * The two readers that ask the forge client run in a subprocess whose `gh`
 * answers with the login under test.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runWithFakeGh } from "../../../lib/test-helpers/run-with-fake-gh.ts";
import { pidAlive } from "../../../plugin/shared/drive/pid-alive.ts";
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
  const PID_ALIVE = join(
    import.meta.dir,
    "../../../plugin/shared/drive/pid-alive.ts",
  );

  /** A `gh api user` that records its pid atomically, sleeps, then answers. */
  const slowGh = (
    login: string,
    delayMs: number,
    marker: string,
    finished: string,
  ) =>
    `#!/usr/bin/env bun
const { renameSync, writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(`${marker}.tmp`)}, String(process.pid));
renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)});
await Bun.sleep(${delayMs});
writeFileSync(${JSON.stringify(finished)}, "");
console.log(${JSON.stringify(login)});
`;

  async function run(
    delayMs: number,
    code: (marker: string, finished: string) => string,
    opts: { gh?: (dir: string) => string; ghCallTimeoutSec?: number } = {},
  ): Promise<{
    out: unknown;
    /** From the stand-in's pid reaching its marker to the snippet's exit. */
    sincePidMs: number | null;
    markerExists: boolean;
    markerPid: number | null;
    finishedExists: boolean;
  }> {
    const dir = mkdtempSync(join(tmpdir(), "jig-github-login-"));
    try {
      const marker = join(dir, "started");
      const finished = join(dir, "finished");
      const result = await runWithFakeGh({
        dir,
        unset: [
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "GH_HOST",
          "GH_REPO",
          "GH_CALL_TIMEOUT",
          "JIG_FORGE_BUDGET",
          "JIG_GITHUB_INSTALLATION_ID",
        ],
        gh:
          opts.gh === undefined
            ? slowGh("mona_acme", delayMs, marker, finished)
            : opts.gh(dir),
        code: `process.env.JIG_GH_CACHE = "off";
process.env.JIG_FORGE_BUDGET = "off";
${opts.ghCallTimeoutSec === undefined ? "" : `process.env.GH_CALL_TIMEOUT = ${JSON.stringify(String(opts.ghCallTimeoutSec))};`}
const { existsSync, readFileSync } = require("node:fs");
const { reuseForgeIdentity } = await import(${JSON.stringify(GITHUB_BUDGET)});
const { pidAlive } = await import(${JSON.stringify(PID_ALIVE)});
reuseForgeIdentity();
const ledger = await import(${JSON.stringify(LEDGER_FORGE)});
const wait = async (path) => {
  const until = Date.now() + 5000;
  while (!existsSync(path) && Date.now() < until) await Bun.sleep(10);
  if (!existsSync(path)) throw new Error("the slow gh never started");
};
const waitGone = async (pid) => {
  const until = Date.now() + 3000;
  while (pidAlive(pid, "") && Date.now() < until) await Bun.sleep(20);
  return !pidAlive(pid, "");
};
${code(JSON.stringify(marker), JSON.stringify(finished))}`,
      });
      const ended = Date.now();
      expectSpawnExit(result, 0);
      const markerExists = existsSync(marker);
      const rawPid = markerExists ? readFileSync(marker, "utf8").trim() : "";
      const parsedPid = Number.parseInt(rawPid, 10);
      return {
        out: JSON.parse(result.stdout.trim().split("\n").at(-1) ?? ""),
        sincePidMs: markerExists ? ended - statSync(marker).mtimeMs : null,
        markerExists,
        markerPid: Number.isFinite(parsedPid) ? parsedPid : null,
        finishedExists: existsSync(finished),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a later caller's deadline bounds its wait", async () => {
    const { out } = await run(
      1200,
      (marker) => `const first = ledger.readLogin(5);
await wait(${marker});
const began = Date.now();
const second = await ledger.readLogin(0.2);
const waited = Date.now() - began;
console.log(JSON.stringify({ second, waited, first: await first }));`,
    );
    const typed = out as {
      second: { ok: boolean };
      waited: number;
      first: unknown;
    };
    expect(typed.second).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    expect(typed.waited).toBeLessThan(800);
    expect(typed.first).toEqual({ ok: true, value: "mona_acme" });
  });

  test("the initiating caller's deadline does not stop the read for a joining caller", async () => {
    const { out } = await run(
      600,
      (marker) => `const first = ledger.readLogin(0.15);
const second = ledger.readLogin(5);
await wait(${marker});
console.log(JSON.stringify({ first: await first, second: await second }));`,
    );
    expect(out).toMatchObject({
      first: {
        ok: false,
        failure: {
          code: "unreadable",
          reason: "the GitHub login lookup exceeded its deadline",
        },
      },
      second: { ok: true, value: "mona_acme" },
    });
  });

  test("one caller's abort does not fail the shared read for another", async () => {
    const { out } = await run(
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

  test("a sole caller's deadline stops the shared gh child instead of holding the process open", async () => {
    // The 150 ms deadline starts counting once the stand-in has written its
    // pid. A Bun stand-in can take longer than that to start on a busy runner,
    // and a deadline that passes before the child runs leaves no child to stop
    // (red after 283 ms on a hosted runner, with no pid written).
    const runResult = await run(
      8000,
      (
        marker,
      ) => `const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
let gated = 0;
globalThis.setTimeout = (fn, ms, ...rest) => {
  if (ms !== 150) return realSetTimeout(fn, ms, ...rest);
  gated += 1;
  const handle = { timer: undefined, cleared: false };
  const until = Date.now() + 5000;
  const arm = () => {
    if (handle.cleared) return;
    handle.timer =
      existsSync(${marker}) || Date.now() > until
        ? realSetTimeout(fn, ms, ...rest)
        : realSetTimeout(arm, 5);
  };
  arm();
  return handle;
};
globalThis.clearTimeout = (handle) => {
  if (handle !== null && typeof handle === "object" && "cleared" in handle) {
    handle.cleared = true;
    realClearTimeout(handle.timer);
  } else realClearTimeout(handle);
};
const result = await ledger.readLogin(0.15);
console.log(JSON.stringify({ result, gated }));`,
      { ghCallTimeoutSec: 8 },
    );
    expect(runResult.out).toEqual({
      result: {
        ok: false,
        failure: {
          code: "unreadable",
          reason: "the GitHub login lookup exceeded its deadline",
        },
      },
      gated: 1,
    });
    expect(runResult.markerExists).toBe(true);
    const pid = runResult.markerPid;
    expect(pid).toBeTypeOf("number");
    expect(runResult.finishedExists).toBe(false);
    // Counted from the pid, so a stand-in slow to start does not count.
    expect(runResult.sincePidMs).toBeLessThan(4000);
    if (typeof pid === "number") expect(pidAlive(pid, "")).toBe(false);
    // Over the stand-in's 8 s, so a child left running fails the checks above
    // rather than the test's limit.
  }, 15_000);

  test("aborting the last active caller stops the shared gh child and lets a later caller start fresh", async () => {
    const runResult = await run(
      0,
      (_marker, finished) => `const firstController = new AbortController();
const secondController = new AbortController();
const first = ledger.readLogin(5, firstController.signal);
const second = ledger.readLogin(5, secondController.signal);
await wait(${finished}.replace(/finished$/, "started-1"));
const pid1 = Number.parseInt(
  readFileSync(${finished}.replace(/finished$/, "started-1"), "utf8").trim(),
  10,
);
firstController.abort();
const firstResult = await first;
const aliveAfterFirst = pidAlive(pid1, "");
secondController.abort();
const secondResult = await second;
const stoppedAfterLast = await waitGone(pid1);
const thirdResult = await ledger.readLogin(5);
console.log(
  JSON.stringify({
    firstResult,
    aliveAfterFirst,
    secondResult,
    stoppedAfterLast,
    thirdResult,
  }),
);`,
      {
        ghCallTimeoutSec: 8,
        gh: (dir) => {
          const started1 = join(dir, "started-1");
          const started2 = join(dir, "started-2");
          const finished = join(dir, "finished");
          return `#!/usr/bin/env bun
const { existsSync, renameSync, writeFileSync } = require("node:fs");
if (!existsSync(${JSON.stringify(started1)})) {
  writeFileSync(${JSON.stringify(`${started1}.tmp`)}, String(process.pid));
  renameSync(${JSON.stringify(`${started1}.tmp`)}, ${JSON.stringify(started1)});
  await Bun.sleep(8000);
  writeFileSync(${JSON.stringify(finished)}, "");
  console.log("stale_login");
} else {
  writeFileSync(${JSON.stringify(`${started2}.tmp`)}, String(process.pid));
  renameSync(${JSON.stringify(`${started2}.tmp`)}, ${JSON.stringify(started2)});
  console.log("mona_acme");
}
`;
        },
      },
    );
    expect(runResult.out).toEqual({
      firstResult: {
        ok: false,
        failure: {
          code: "unreadable",
          reason: "the collector deadline passed",
        },
      },
      aliveAfterFirst: true,
      secondResult: {
        ok: false,
        failure: {
          code: "unreadable",
          reason: "the collector deadline passed",
        },
      },
      stoppedAfterLast: true,
      thirdResult: { ok: true, value: "mona_acme" },
    });
    expect(runResult.finishedExists).toBe(false);
  });

  test("a non-positive deadline fails immediately without spawning gh, while a cached login still answers", async () => {
    const uncached = await run(
      0,
      () => `const zero = await ledger.readLogin(0);
const negative = await ledger.readLogin(-1);
console.log(JSON.stringify({ zero, negative }));`,
    );
    const expired = {
      ok: false,
      failure: {
        code: "unreadable",
        reason: "the GitHub login lookup exceeded its deadline",
      },
    };
    expect(uncached.out).toEqual({ zero: expired, negative: expired });
    expect(uncached.markerExists).toBe(false);

    const cached = await run(
      0,
      () => `const resolved = await ledger.readLogin(5);
const again = await ledger.readLogin(0);
console.log(JSON.stringify({ resolved, again }));`,
    );
    expect(cached.out).toEqual({
      resolved: { ok: true, value: "mona_acme" },
      again: { ok: true, value: "mona_acme" },
    });
  });
});
