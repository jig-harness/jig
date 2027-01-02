// Scope: a consent at Atlassian that comes back through the installed front and
// the installed Hub to `consent-jira`: that only the command that registered a
// `state` gets its code, once and in time, that the Hub cannot use it, and that
// neither program writes any of it down.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import {
  jiraConsents,
  STATE_MS,
} from "../../packages/hub/src/program/jira-callback.ts";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import { enrollmentScratch, FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { type Program, withProgram } from "./hub-program-install.ts";
import { waitForProgramOutput, readProgramLine } from "./hub-program-output.ts";
import {
  type Atlassian,
  atlassian,
  closedDatabaseConfig,
  CALLBACK,
  HUB_ACCOUNT,
  jiraSignIn,
} from "./jira-sign-in-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const ORIGIN = new URL(CALLBACK).origin;
const PATH = new URL(CALLBACK).pathname;
const PERSON = "Alice@example.com";
const ALICE = {
  "X-Forwarded-Host": new URL(ORIGIN).host,
  "Tailscale-User-Login": "alice@example.com",
  "X-Forwarded-For": "192.0.2.7",
};
const FIRST_START_MS = 7 * 60_000;
const STATE = "s".repeat(43);

let jira: Atlassian;
let server: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  jira = atlassian();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => jira.answer(request),
  });
});
afterEach(() => server.stop(true));

/** The installed front before this Hub, and all it printed once it ended. */
async function startFront(cwd: string, hubUrl: string) {
  const socketPath = join(cwd, "front-run", "front.sock");
  writeFileSync(
    join(cwd, "front.json"),
    JSON.stringify({
      hubUrl: new URL(hubUrl).origin,
      dashboardOrigin: ORIGIN,
      frontSecretFile: join(cwd, "front-secret"),
      socketPath,
    }),
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-install",
      "--no-env-file",
      "front/main.js",
      "start",
      "front.json",
    ],
    {
      cwd,
      env: installEnv(cwd, join(cwd, "denied.log")),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const errors = child.stderr.text();
  const line = await waitForProgramOutput(
    child,
    readProgramLine(child.stdout),
    errors,
    "front start",
    10_000,
  );
  return {
    get: (query: string, headers: Record<string, string> = ALICE) =>
      fetch(`http://localhost${PATH}${query}`, { unix: socketPath, headers }),
    async end() {
      child.kill("SIGTERM");
      await child.exited;
      return line + (await errors);
    },
  };
}

/** Every file below the directory that holds one of these values. */
function holding(directory: string, values: readonly string[]): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((name) => join(directory, name))
    .filter((file) => statSync(file).isFile())
    .filter((file) => {
      const bytes = readFileSync(file);
      return values.some((value) => bytes.includes(value));
    });
}

const settings = (cwd: string) => {
  writeFileSync(join(cwd, "front-secret"), FRONT_SECRET, { mode: 0o600 });
  return {
    authMode: "both",
    dashboardOrigin: ORIGIN,
    frontSecretFile: join(cwd, "front-secret"),
    recoveryLogPath: join(cwd, "recovery.sqlite"),
    // This Hub keeps its recovery log in a file, so it names no server.
    recoveryUrlFile: undefined,
    recoveryOperatorUrlFile: undefined,
  };
};

const BOB = { ...ALICE, "Tailscale-User-Login": "bob@example.com" };

async function allow(
  { cwd, runBeside }: Program,
  overrides: object,
  viewer: string,
) {
  writeFileSync(
    join(cwd, "scope.json"),
    JSON.stringify({ capabilities: ["work.read"], repositories: [] }),
  );
  const { exitCode, stdout, stderr } = await runBeside("allow", { overrides }, [
    viewer,
    "--scope",
    "scope.json",
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0, "allow");
}

test("a consent comes back through the front and the Hub, which cannot use or keep it", async () => {
  await withProgram(async (program) => {
    const { cwd, run, serve, clock } = program;
    await buildPackage(ROOT, "packages/front", join(cwd, "front"));
    const overrides = settings(cwd);
    run("provision", overrides);
    // The command is another account's than the Hub's.
    const args = ["--hub", closedDatabaseConfig(cwd), "--person", PERSON];
    const seen: string[] = [];
    let printed = "";
    const logs = await serve(
      async ({ feed }) => {
        // A new Hub admits nobody in its first six minutes.
        clock.set(FIRST_START_MS);
        for (const viewer of [
          "front:alice@example.com",
          "front:bob@example.com",
        ])
          await allow(program, overrides, viewer);
        const front = await startFront(cwd, feed);
        const read = jiraSignIn(cwd, jira, server.url.href);
        /** The browser's part. It pastes nothing. */
        const visit =
          (
            query: (state: string) => string,
            status: number,
            words: string,
            who = ALICE,
          ) =>
          async (state: string) => {
            seen.push(state);
            const page = await front.get(query(state), who);
            expect([page.status, await page.text()]).toEqual([
              status,
              expect.stringContaining(words),
            ]);
            expect(page.headers.get("cache-control")).toBe("no-store");
            expect(page.headers.get("referrer-policy")).toBe("no-referrer");
            return undefined;
          };
        let used = "";
        const first = await read.consent({
          args,
          paste: visit(
            (state) => {
              used = `?state=${state}&code=${jira.agree("read")}&more=1`;
              return used;
            },
            200,
            "Go back to your terminal",
          ),
        });
        expectSpawnExit(first, 0);
        expect(first.stdout).toContain("goes on by itself");
        expect(first.stderr).toBe("");
        expect(read.leaked(first.stdout + first.stderr)).toEqual([]);
        expect(read.record().accountId).toBe(HUB_ACCOUNT);
        expect(jira.isLive(read.token())).toBe(true);
        const again = await front.get(used);
        expect([again.status, await again.text()]).toEqual([
          400,
          expect.stringContaining("Nothing waits for this answer"),
        ]);

        // The write app's code goes the same way, and only its command has the
        // secret that makes tokens of it.
        const write = jiraSignIn(cwd, jira, server.url.href, "write");
        const before = jira.tokenRequests().length;
        const second = await write.consent({
          args: [...args, "--account", HUB_ACCOUNT],
          paste: async (state) => {
            // A code under a `state` of nobody reaches no command.
            await visit(
              () => `?state=${STATE}&code=${jira.agree("write")}`,
              400,
              "Nothing waits",
            )(state);
            // Nor does the answer of another person, whom this Hub admits too.
            for (const answer of ["error=access_denied", "code=x"])
              await visit(
                () => `?state=${state}&${answer}`,
                400,
                "started for another person",
                BOB,
              )(state);
            return visit(
              () => `?state=${state}&code=${jira.agree("write")}`,
              200,
              "Go back",
            )(state);
          },
        });
        expectSpawnExit(second, 0);
        expect(write.record().app).toBe("write");
        const bodies = jira.tokenRequests().slice(before);
        expect(bodies.map(({ body }) => body?.client_secret)).toEqual([
          jira.clients.write.secret,
        ]);

        const refused = await read.consent({
          args,
          paste: visit(
            (state) => `?state=${state}&error=access_denied`,
            200,
            "Go back",
          ),
        });
        expectSpawnExit(refused, 1);
        expect(refused.stderr).toContain(
          "Atlassian refused the consent (access_denied)",
        );

        // The Hub waits, and the operator pastes all the same.
        let state = "";
        const pasted = await read.consent({
          args,
          paste: (asked) => {
            state = asked;
            return `${CALLBACK}?state=${asked}&code=${jira.agree("read")}`;
          },
        });
        expectSpawnExit(pasted, 0);
        expect(pasted.stderr).toBe("");
        const late = await front.get(`?state=${state}&code=x`);
        expect([late.status, await late.text()]).toEqual([
          400,
          expect.stringContaining("Nothing waits"),
        ]);

        // Ten minutes on, the Hub has forgotten the `state`.
        const slow = await read.consent({
          args,
          paste: async (asked) => {
            clock.set(FIRST_START_MS + STATE_MS);
            await visit(
              () => `?state=${asked}&code=${jira.agree("read")}`,
              400,
              "Nothing waits",
            )(asked);
            // The command looks once a second, and learns it from the Hub.
            await Bun.sleep(3_000);
            return `${CALLBACK}?state=${asked}&code=${jira.agree("read")}`;
          },
        });
        expectSpawnExit(slow, 0);
        expect(slow.stderr).toContain("Paste the whole address");
        printed = await front.end();
      },
      { overrides },
    );
    const planted = [...jira.secrets, ...seen];
    expect(seen.length).toBeGreaterThan(3);
    const said = printed + JSON.stringify(logs);
    expect(planted.filter((value) => said.includes(value))).toEqual([]);
    // Closed to this test too, and to every program that ran here.
    rmSync(join(cwd, "database-url"));
    // Nothing of the Hub's own holds a code, a `state` or the app's secret.
    for (const name of readdirSync(cwd))
      if (/^(hub\.sqlite|recovery\.sqlite|config\.json|denied)/.test(name))
        expect([name, holding(cwd, planted).includes(join(cwd, name))]).toEqual(
          [name, false],
        );
    const denied = join(cwd, "denied.log");
    expect(existsSync(denied) ? readFileSync(denied, "utf8") : "").toBe("");
  });
}, 120_000);

test("a Hub that is not there, or has another address, leaves the pasted way", async () => {
  await withProgram(async (program) => {
    const { cwd, run, serve } = program;
    const overrides = settings(cwd);
    const args = ["--hub", join(cwd, "config.json"), "--person", PERSON];
    const read = jiraSignIn(cwd, jira, server.url.href);
    const none = await read.consent({ args });
    expectSpawnExit(none, 1);
    expect(none.asked).toBeUndefined();
    run("provision", overrides);
    const without = await read.consent({ args });
    expectSpawnExit(without, 0);
    expect(without.stderr).toContain("Paste the whole address");
    await serve(
      async () => {
        const elsewhere = await read.consent({ args });
        expectSpawnExit(elsewhere, 0);
        expect(elsewhere.stderr).toContain(
          "this Hub's callback is https://other.example.com",
        );
      },
      {
        overrides: {
          ...overrides,
          dashboardOrigin: "https://other.example.com",
        },
      },
    );
  });
}, 60_000);

test("a look at the Hub that fails does not end the wait for the browser", async () => {
  await withProgram(async ({ cwd, run, config }) => {
    run("provision", settings(cwd));
    const asked: string[] = [];
    let code = "";
    const directory = `${config.databasePath}.admin`;
    mkdirSync(directory, { recursive: true });
    // A Hub that hangs up at the first look, as one under load may.
    const hub = createServer(async (request, reply) => {
      const { command } = (await new Response(
        Readable.toWeb(request) as ReadableStream,
      ).json()) as { command: string };
      asked.push(command);
      if (asked.length === 2) return void request.socket.destroy();
      const value = command.endsWith("register") ? { ticket: "t" } : { code };
      reply.end(JSON.stringify({ ok: true, value }));
    });
    await new Promise<void>((resolve) =>
      hub.listen(join(directory, "9"), () => resolve()),
    );
    try {
      const read = jiraSignIn(cwd, jira, server.url.href);
      const ran = await read.consent({
        args: ["--hub", join(cwd, "config.json"), "--person", PERSON],
        paste: () => {
          code = jira.agree("read");
          return undefined;
        },
      });
      expectSpawnExit(ran, 0);
      expect(ran.stderr).toBe("");
      expect(asked.slice(0, 3)).toEqual([
        "jira-consent-register",
        "jira-consent-collect",
        "jira-consent-collect",
      ]);
    } finally {
      hub.closeAllConnections();
      hub.close();
    }
  });
}, 60_000);

const viewer = {
  kind: "front",
  id: "front:alice:40example.com",
  capabilities: [],
} as const;
const ask = (
  consents: ReturnType<typeof jiraConsents>,
  query: string,
  principal: HubRequest["principal"] = viewer,
) =>
  Object.values(consents.handlers)[0]?.({
    principal,
    query,
  } as HubRequest) as { readonly status: number };

test("a state is taken once, in time, and its code goes only to its own command", () => {
  let nowMs = 0;
  const consents = jiraConsents(ORIGIN, () => nowMs);
  const register = (state: string) =>
    consents.register({ state, callback: CALLBACK, person: PERSON }).ticket;
  const [mine, others] = [register(STATE), register("o".repeat(43))];
  expect(() => register(STATE)).toThrow("known");
  expect(() => register("short")).toThrow("invalid state");
  expect(() =>
    consents.register({
      state: "n".repeat(43),
      callback: "https://other.example.com/sources/jira/callback",
      person: PERSON,
    }),
  ).toThrow("this Hub's callback");
  expect(() =>
    consents.register({
      state: "n".repeat(43),
      callback: CALLBACK,
      person: " ",
    }),
  ).toThrow("invalid person");

  for (const query of [
    "",
    `?state=${STATE}`,
    `?code=c`,
    `?state=${"x".repeat(43)}&code=c`,
    `?state=${STATE}&state=${STATE}&code=c`,
    `?state=${STATE}&code=c&code=d`,
    `?state=${STATE}&code=c&error=access_denied`,
    `?state=${STATE}&code=c&more=1`,
    `?state=${STATE}&code=`,
    `?state=${STATE}&code=${"c".repeat(4_097)}`,
    `?state=${STATE}&code=a%0Ab`,
    `?state=${STATE}&error=%3Cb%3E`,
  ])
    expect([query, ask(consents, query).status]).toEqual([query, 400]);
  expect(consents.collect({ ticket: mine })).toEqual({});
  // Neither a viewer's token nor a session is the front.
  for (const kind of ["bearer", "session"] as const)
    expect(() =>
      ask(consents, `?state=${STATE}&code=c`, { ...viewer, kind }),
    ).toThrow();

  // Another person can neither refuse nor answer.
  for (const answer of ["error=access_denied", "code=c"])
    expect(
      ask(consents, `?state=${STATE}&${answer}`, {
        ...viewer,
        id: "front:bob:40example.com",
      }).status,
    ).toBe(400);
  expect(consents.collect({ ticket: mine })).toEqual({});

  expect(ask(consents, `?state=${STATE}&code=c%2Bd`).status).toBe(200);
  expect(ask(consents, `?state=${STATE}&code=other`).status).toBe(400);
  expect(consents.collect({ ticket: others })).toEqual({});
  // The `state` is in the browser's address, so it does not name its command.
  for (const ticket of [STATE, "x"])
    expect(() => consents.collect({ ticket })).toThrow("no consent waits");
  expect(consents.collect({ ticket: mine })).toEqual({ code: "c+d" });
  expect(() => consents.collect({ ticket: mine })).toThrow("no consent waits");
  expect(ask(consents, `?state=${STATE}&code=c`).status).toBe(400);

  // A code that nobody fetched goes with its `state`.
  expect(ask(consents, `?state=${"o".repeat(43)}&code=c`).status).toBe(200);
  nowMs = STATE_MS;
  expect(() => consents.collect({ ticket: others })).toThrow();
  const late = register(STATE);
  nowMs = 2 * STATE_MS - 1;
  expect(ask(consents, `?state=${STATE}&code=c`).status).toBe(200);
  consents.end({ ticket: late });
  expect(() => consents.collect({ ticket: late })).toThrow();
  for (let at = 0; at < 8; at += 1) register(String(at).repeat(43));
  expect(() => register("z".repeat(43))).toThrow("too many");
});

test("the front passes exactly the callback's three fields, and as its person", async () => {
  using scratch = enrollmentScratch();
  const seen: (string | undefined)[][] = [];
  const hub = createServer((request, reply) => {
    const { url, headers } = request;
    seen.push([
      url,
      headers["x-jig-viewer"] as string,
      headers.cookie,
      headers.referer,
    ]);
    reply.end("page");
  });
  const directory = join(scratch.directory, "run");
  mkdirSync(directory, { mode: 0o700 });
  await new Promise<void>((resolve) =>
    hub.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = hub.address() as { port: number };
  const front = createFront({
    hubUrl: `http://127.0.0.1:${port}`,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
    // Nobody listens there: a session does not lead the answer away.
    hubAuthSocketPath: join(directory, "auth.sock"),
  });
  const unix = join(directory, "front.sock");
  await new Promise<void>((resolve) => front.listen(unix, resolve));
  try {
    const get = async (
      query: string,
      { headers = ALICE, method = "GET" } = {},
    ) =>
      (
        await fetch(`http://localhost${PATH}${query}`, {
          unix,
          method,
          headers: {
            ...headers,
            Cookie: "__Host-jig_session=mine",
            Referer: "https://x.test/",
          },
        })
      ).status;
    for (const [query, passed] of [
      [`?code=a%2Bb&state=${STATE}`, `?state=${STATE}&code=a%2Bb`],
      [
        `?error=access_denied&error_description=secret&state=${STATE}`,
        `?state=${STATE}&error=access_denied`,
      ],
    ]) {
      expect(await get(query ?? "")).toBe(200);
      expect(seen.pop()).toEqual([
        `${PATH}${passed}`,
        "alice@example.com",
        undefined,
        undefined,
      ]);
    }
    for (const query of [
      "",
      "?",
      "?other=1",
      `?state=${STATE}&state=x&code=c`,
      "?code=c&code=c",
      `?state=${"s".repeat(65)}&code=c`,
      `?code=${"c".repeat(4_097)}`,
      `?error=${"e".repeat(65)}`,
    ])
      expect([query, await get(query)]).toEqual([query, 404]);
    const whole = `?state=${STATE}&code=c`;
    const { "Tailscale-User-Login": _, ...nobody } = ALICE;
    expect(await get(whole, { headers: nobody as typeof ALICE })).toBe(403);
    expect(await get(whole, { method: "POST" })).toBe(404);
    expect(await get(`/more${whole}`)).toBe(404);
    expect(seen).toEqual([]);
  } finally {
    front.closeAllConnections();
    front.close();
    hub.closeAllConnections();
    hub.close();
  }
});
