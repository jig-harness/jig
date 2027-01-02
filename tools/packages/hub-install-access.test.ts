// Scope: the installer's last step, which gives the person who installs access
// to the dashboard. The Hub and its commands are the built programs, and the
// step runs as a process of its own, so that it can be killed. Tailscale's
// answer is a stand-in, and every account is this one.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import {
  expectSpawnExit,
  expectSpawnExitNot,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { confirmDashboardLogin } from "../hub-install/access-answer.ts";
import { DEFAULT_LAYOUT } from "../hub-install/layout.ts";
import { readTailscale } from "../hub-install/machine.ts";
import { FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { type Program, withProgram } from "./hub-program-install.ts";
import { frame } from "./hub-viewer-requests.ts";

const TOOLS = join(import.meta.dir, "../hub-install");
const ORIGIN = "https://machine.example.ts.net:8450";
const ALICE = "alice@example.com";
const REPOSITORY = "Acme/App";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PAST_HOLD = 7 * MINUTE;
const GIVEN = {
  capabilities: ["health.read", "work.operate", "work.read"],
  repositories: ["acme/app"],
  fleetScope: "all",
};
const BY_HAND = '"Who may open the dashboard" in tools/hub-install/README.md';

/** The step as the root program runs it. It notes each `allow` that it sends
 * with the file of its terms, and kills itself beside one when told to. */
const STEP = `
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { runCommand } from ${JSON.stringify(join(TOOLS, "commands.ts"))};
import { finishSetup } from ${JSON.stringify(join(TOOLS, "finish.ts"))};
const { tailscale, notes, kill, options } = JSON.parse(process.argv[2]);
const end = () => process.kill(process.pid, "SIGKILL");
const runner = (command, how) => {
  if (command[0] === "tailscale")
    return { exitCode: 0, stdout: JSON.stringify(tailscale), stderr: "" };
  if (!command.includes("allow")) return runCommand(command, how);
  const scope = command[command.indexOf("--scope") + 1];
  const mode = (statSync(scope).mode & 0o777).toString(8);
  const terms = JSON.parse(readFileSync(scope, "utf8"));
  appendFileSync(notes, JSON.stringify({ scope, mode, terms, args: command.slice(5) }) + "\\n");
  if (kill === "before") end();
  const ran = runCommand(command, how);
  if (kill === "after" && ran.exitCode === 0) end();
  return ran;
};
try {
  await finishSetup({ ...options, runner });
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
`;

const statusOf = (login: string | undefined, tags?: readonly string[]) => ({
  BackendState: "Running",
  Self: {
    DNSName: "machine.example.ts.net.",
    UserID: 7,
    ...(tags ? { Tags: tags } : {}),
  },
  User: login === undefined ? {} : { "7": { LoginName: login } },
});

interface Note {
  readonly scope: string;
  readonly mode: string;
  readonly terms: unknown;
  readonly args: readonly string[];
}

interface StepInput {
  /** What Tailscale calls the person of this machine. */
  readonly login?: string;
  /** The name that the person confirmed. Left out, it is `login`. */
  readonly confirmed?: string | null;
  readonly tags?: readonly string[];
  readonly kill?: "before" | "after";
}

/** The installed copy, its settings and the step, around one Hub. */
function installation({ cwd, config, clock }: Program) {
  const secret = join(cwd, "front-secret");
  writeFileSync(secret, FRONT_SECRET, { mode: 0o600 });
  const overrides = {
    authMode: "both",
    dashboardOrigin: ORIGIN,
    frontSecretFile: secret,
    recoveryLogPath: join(cwd, "recovery.sqlite"),
    recoveryUrlFile: undefined,
    recoveryOperatorUrlFile: undefined,
  };
  const layout = {
    ...DEFAULT_LAYOUT,
    etcDir: join(cwd, "etc"),
    hubHome: join(cwd, "hub-home"),
    runDir: join(cwd, "run"),
    lockFile: join(cwd, "lock", "install.lock"),
  };
  for (const dir of [layout.etcDir, layout.hubHome, layout.runDir])
    mkdirSync(dir, { mode: 0o755 });
  const hubConfig = join(layout.etcDir, "hub.json");
  writeFileSync(hubConfig, JSON.stringify({ ...config, ...overrides }));
  const installed = join(cwd, "a".repeat(40));
  symlinkSync(cwd, installed);
  writeFileSync(join(cwd, "step.ts"), STEP);
  const notes = join(cwd, "notes");
  const account = {
    name: "tester",
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    home: layout.hubHome,
  };

  function begin({
    login = ALICE,
    confirmed = login,
    tags,
    kill,
  }: StepInput = {}) {
    const input = {
      tailscale: statusOf(login, tags),
      notes,
      kill,
      options: {
        installed,
        repository: REPOSITORY,
        ...(confirmed === null ? {} : { dashboardLogin: confirmed }),
        layout,
        accounts: { hub: account, agents: account },
      },
    };
    return Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        ...clock.preload,
        "step.ts",
        JSON.stringify(input),
      ],
      { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
  }

  /** Run the step to its end, which is this code, and give what it said. */
  async function step(input?: StepInput, code = 0) {
    const child = begin(input);
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    // A killed child has no code of its own, only its signal.
    const ended = {
      exitCode: child.signalCode === "SIGKILL" ? null : exitCode,
      stdout,
      stderr,
    };
    if (input?.kill) expectSpawnKilled(ended, "the step");
    else {
      expectSpawnExit(ended, code, "the step");
      // The file with the terms is gone, also after a refusal.
      expect(existsSync(join(layout.runDir, "dashboard-scope.json"))).toBe(
        false,
      );
    }
    return stdout + stderr;
  }

  /** One of the Hub's own commands, as its administrator types it. */
  async function hub(command: string, ...args: readonly string[]) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        join(cwd, "hub/main.js"),
        command,
        hubConfig,
        ...args,
      ],
      { cwd, stdout: "pipe", stderr: "pipe", timeout: 20_000 },
    );
    const [stdout, stderr] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    assert.equal(child.exitCode, 0, stderr);
    return JSON.parse(stdout);
  }

  async function allowByHand(login: string, scope: object, days = 90) {
    const file = join(cwd, "by-hand.json");
    writeFileSync(file, JSON.stringify(scope));
    const args = [`front:${login}`, "--scope", file, "--days", String(days)];
    return await hub("allow", ...args);
  }

  return {
    overrides,
    begin,
    step,
    hub,
    allowByHand,
    viewers: () => hub("viewers"),
    sent: (): Note[] =>
      existsSync(notes)
        ? readFileSync(notes, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}

type Installation = ReturnType<typeof installation>;
type Walk = (at: Installation, program: Program, feed: string) => Promise<void>;

/** A new Hub. Its clock stands `startMs` after its first start. */
async function withHub(
  startMs: number,
  walk: Walk,
  prepare?: (at: Installation, program: Program) => Promise<void>,
) {
  await withProgram(async (program) => {
    const at = installation(program);
    program.run("provision", at.overrides);
    await prepare?.(at, program);
    await program.serve(
      async ({ feed }) => {
        program.clock.set(startMs);
        await walk(at, program, feed);
      },
      { overrides: at.overrides },
    );
  });
}

/** What a device of this person gets from the dashboard. */
async function openFront(cwd: string, feed: string) {
  const unix = join(cwd, "front.sock");
  const server = createFront({
    hubUrl: new URL(feed).origin,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => server.listen(unix, resolve));
  return {
    async ask(login: string, path: string, message: object) {
      const answer = await fetch(`http://localhost${path}`, {
        unix,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ORIGIN,
          "X-Forwarded-Host": new URL(ORIGIN).host,
          "Tailscale-User-Login": login,
          "X-Forwarded-For": "192.0.2.7",
        },
        body: JSON.stringify(message),
      });
      return { status: answer.status, body: await answer.json() };
    },
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

const HELLO = frame("viewer.hello", {
  clientKind: "browser",
  protocolVersions: [1],
});
const WORK = frame("work.list", {});

test("a run waits for the rest of the six minutes, and then only this login gets in", async () => {
  await withHub(0, async (at, { clock, cwd }, feed) => {
    using front = await openFront(cwd, feed);
    expect((await front.ask(ALICE, "/feed/work/list", WORK)).status).toBe(403);
    // Killed in the wait, it leaves nothing behind.
    const first = at.begin();
    const reader = first.stdout.getReader();
    const line = new TextDecoder().decode((await reader.read()).value);
    expect(line).toMatch(
      /^Waiting for the six minutes to end \([0-6]:[0-5]\d left\)\n$/,
    );
    first.kill("SIGKILL");
    await first.exited;
    expect(await at.viewers()).toEqual([]);

    const second = at.begin();
    const output = second.stdout.getReader();
    let text = new TextDecoder().decode((await output.read()).value);
    expect(text).toContain("Waiting for the six minutes to end (");
    clock.set(PAST_HOLD);
    for (;;) {
      const { done, value } = await output.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect({
      code: await second.exited,
      errors: await second.stderr.text(),
    }).toEqual({ code: 0, errors: "" });
    expect(text).toContain(
      `  ok  ${ALICE} may open the dashboard from another device until `,
    );
    expect(text).not.toContain("Days left");

    const [viewer, ...others] = await at.viewers();
    expect(others).toEqual([]);
    expect(viewer).toMatchObject({
      viewer: `front:${ALICE}`,
      status: "active",
      ...GIVEN,
      tokens: [],
    });
    expect(viewer.expiresAtMs - clock.now()).toBeGreaterThan(90 * DAY - MINUTE);
    expect(viewer.expiresAtMs - clock.now()).toBeLessThanOrEqual(90 * DAY);
    for (const { mode, terms } of at.sent())
      expect({ mode, terms }).toEqual({ mode: "600", terms: GIVEN });

    for (const [path, message] of [
      ["/feed/hello", HELLO],
      ["/feed/work/list", WORK],
    ] as const) {
      expect((await front.ask(ALICE, path, message)).status).toBe(200);
      expect((await front.ask("bob@example.com", path, message)).status).toBe(
        403,
      );
    }
    await at.hub("revoke", "viewer", `front:${ALICE}`);
    expect((await front.ask(ALICE, "/feed/work/list", WORK)).status).toBe(403);
  });
}, 90_000);

test("a run killed beside its `allow` is finished by the next one, which sends no second one", async () => {
  await withHub(PAST_HOLD, async (at) => {
    await at.step({ kill: "before" });
    expect(await at.viewers()).toEqual([]);
    await at.step({ kill: "after" });
    const given = await at.viewers();
    expect(given).toMatchObject([GIVEN]);
    expect(at.sent()).toHaveLength(2);
    for (const _ of [1, 2]) {
      const text = await at.step();
      expect(text).toContain(
        `  ok  ${ALICE} may open the dashboard from another device until `,
      );
    }
    expect(at.sent()).toHaveLength(2);
    expect(await at.viewers()).toEqual(given);
  });
}, 90_000);

test("rights that differ, and a revocation, stay as they are and are named", async () => {
  await withHub(PAST_HOLD, async (at) => {
    const cases = {
      "narrower@example.com": { ...GIVEN, capabilities: ["work.read"] },
      "wider@example.com": {
        ...GIVEN,
        capabilities: [...GIVEN.capabilities, "work.merge"],
        forgeLogin: "wider",
      },
      "elsewhere@example.com": { ...GIVEN, repositories: ["acme/other"] },
      "nofleet@example.com": { ...GIVEN, fleetScope: "none" },
      "named@example.com": { ...GIVEN, forgeLogin: "named" },
    };
    for (const [login, scope] of Object.entries(cases))
      await at.allowByHand(login, scope);
    await at.allowByHand("revoked@example.com", GIVEN);
    await at.hub("revoke", "viewer", "front:revoked@example.com");
    const before = await at.viewers();

    for (const login of Object.keys(cases)) {
      const text = await at.step({ login });
      expect(text).toContain(
        `  ok  ${login} may open the dashboard from another device until `,
      );
      expect(text).toContain("This is not what this step gives, and it stays");
      expect(text).toContain(BY_HAND);
    }
    const wider = await at.step({ login: "wider@example.com" });
    expect(wider).toContain(
      "rights health.read, work.merge, work.operate, work.read; repositories acme/app; machines all; forgeLogin.",
    );
    const revoked = await at.step({ login: "revoked@example.com" });
    expect(revoked).toContain(
      "revoked@example.com may not open the dashboard: this access was revoked. This run leaves it so.",
    );
    expect(revoked).not.toContain("  ok  ");
    expect(at.sent()).toEqual([]);
    expect(await at.viewers()).toEqual(before);
  });
}, 90_000);

test("each run says the end, warns in the last 14 days and renews nothing", async () => {
  await withHub(PAST_HOLD, async (at, { clock }) => {
    await at.step();
    const given = await at.viewers();
    const until = `${ALICE} may open the dashboard from another device until `;
    for (const [day, says, silent] of [
      [75, [until], "Days left"],
      [76, [until, "Days left: 14. This run does not renew it."], "ended"],
      [77, [until, "Days left: 13. This run does not renew it."], "ended"],
      [
        91,
        [`The access of ${ALICE} to the dashboard ended on `, BY_HAND],
        "  ok  ",
      ],
    ] as const) {
      clock.set(PAST_HOLD + day * DAY);
      const text = await at.step();
      for (const said of says) expect(text).toContain(said);
      expect(text).not.toContain(silent);
    }
    expect(at.sent()).toHaveLength(1);
    expect(await at.viewers()).toEqual(given);
  });
}, 90_000);

test("only the confirmed name of this machine gets access", async () => {
  await withHub(PAST_HOLD, async (at) => {
    const other = await at.step({ confirmed: "bob@example.com" }, 2);
    expect(other).toContain(
      `--dashboard-login names "bob@example.com", but the Tailscale name of this machine is ${ALICE}`,
    );
    for (const input of [
      { tags: ["tag:server"] },
      { login: "tagged-devices" },
      { login: "installer" },
    ]) {
      await at.step(input, 2);
      expect(await at.step({ ...input, confirmed: null })).toBe("");
    }
    expect(await at.step({ confirmed: null })).toBe("");
    expect(at.sent()).toEqual([]);
    expect(await at.viewers()).toEqual([]);
    // Who has access already is told so, without a yes.
    await at.step();
    const again = await at.step({ confirmed: null });
    expect(again).toContain(
      `${ALICE} may open the dashboard from another device until `,
    );
  });
}, 90_000);

test("a hold that names no end stops the run with the Hub's own sentence", async () => {
  const restoredEffect = async (at: Installation, program: Program) => {
    // An agent's launch from before the six minutes, which nobody settled.
    await program.serve(() => Promise.resolve(), { overrides: at.overrides });
    using db = new Database(program.config.databasePath);
    for (const row of [
      "work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work','w','w',1,1,1,'{}')",
      "attempt VALUES ('work','w',1,'host','boot',1,'lease',1,NULL,NULL,NULL,1)",
      `effect VALUES ('work','launch','w',1,'${"a".repeat(32)}','launch','{}','digest',1,'possibly-started','{}',1)`,
    ])
      db.run(`INSERT INTO ${row}`);
  };
  await withHub(
    PAST_HOLD,
    async (at) => {
      const text = await at.step(undefined, 2);
      expect(text).toContain(
        `The Hub gave ${ALICE} no access to the dashboard: quarantine-active: nothing new is admitted until restored effects are settled, escalated or, for a revoked host, decided by the owner`,
      );
      expect(text).not.toContain("Waiting");
      expect(at.sent()).toHaveLength(1);
      expect(await at.viewers()).toEqual([]);
    },
    restoredEffect,
  );
}, 90_000);

/** The question as the person sees it, and who gets access after the answer. */
async function asked(
  answer: string | undefined,
  tailscale: ReturnType<typeof readTailscale>,
  given?: string,
) {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
  });
  const questions: string[] = [];
  try {
    const login = await confirmDashboardLogin({
      tailscale,
      installed: "/opt/jig/copy",
      repository: "acme/app",
      given,
      prompter:
        answer === undefined
          ? undefined
          : {
              ask: async (question) => {
                questions.push(question);
                return answer;
              },
              secret: () => Promise.reject(new Error("no secret is asked")),
            },
    });
    return { login, questions, text: printed.join("\n") };
  } finally {
    log.mockRestore();
  }
}

const named = (login: string | undefined, tags?: readonly string[]) =>
  readTailscale(() => ({
    exitCode: 0,
    stdout: JSON.stringify(statusOf(login, tags)),
    stderr: "",
  }));
const LATER = `sudo ${process.execPath} --no-env-file tools/hub-install/finish-privileged.ts --installed /opt/jig/copy --repository acme/app --dashboard-login '<your Tailscale name>'`;

test("the question names the login and what it gets, and only a yes counts", async () => {
  const question = `${ALICE} is the Tailscale name of this machine. Is this you? It may then see all machines of this Hub and start, stop and answer work in acme/app, from every other device signed in with it. [y/N] `;
  for (const yes of ["y", "Yes", " yes "])
    expect(await asked(yes, named(ALICE))).toEqual({
      login: ALICE,
      questions: [question],
      text: "",
    });
  for (const no of ["", "n", "no", "yesterday", ALICE]) {
    const { login, questions, text } = await asked(no, named(ALICE));
    expect({ no, login, questions }).toEqual({
      no,
      login: undefined,
      questions: [question],
    });
    expect(text).toContain("This run gives nobody access to the dashboard.");
    expect(text).toContain(LATER);
  }
});

/** The question on a real terminal. `early` is typed while the programs are
 * still built, and each answer once its text is there, in order. */
async function onTerminal(
  early: string,
  answers: readonly (readonly [string, string])[],
  given?: string,
) {
  const program = `
import { confirmDashboardLogin } from ${JSON.stringify(join(TOOLS, "access-answer.ts"))};
import { prompterFor } from ${JSON.stringify(join(TOOLS, "answers.ts"))};
const setRaw = process.stdin.setRawMode.bind(process.stdin);
process.stdin.setRawMode = (on) => {
  const stdin = setRaw(on);
  process.stdout.write("raw " + on + "\\n");
  return stdin;
};
const built = new Promise((resolve) => process.once("SIGUSR1", resolve));
// A process that waits only for a signal ends.
const waiting = setInterval(() => undefined, 1_000);
process.stdout.write("building\\n");
await built;
clearInterval(waiting);
const login = await confirmDashboardLogin({
  tailscale: { login: ${JSON.stringify(ALICE)}, tagged: false },
  installed: "/opt/jig/copy",
  repository: "acme/app",
  given: ${JSON.stringify(given)},
  prompter: prompterFor({}),
});
console.log("access:", login ?? "nobody");
process.exit(0);
`;
  const left = [...answers];
  let isBuilt = false;
  let seen = "";
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", program], {
    timeout: 20_000,
    terminal: {
      data(terminal, data) {
        seen += new TextDecoder().decode(data);
        if (!isBuilt && seen.includes("building")) {
          isBuilt = true;
          terminal.write(early);
          child.kill("SIGUSR1");
        }
        const [next] = left;
        if (next === undefined || !seen.includes(next[0])) return;
        left.shift();
        terminal.write(next[1]);
      },
    },
  });
  const exitCode = await child.exited;
  return { exitCode, stdout: seen, stderr: "" };
}

test.each([
  ["y and Enter, then Enter", "y\n", "\n", "nobody"],
  ["y and Enter, then y", "y\n", "y\n", ALICE],
  ["y without Enter, then Enter", "y", "\n", "nobody"],
])(
  "what was typed before the question does not count: %s",
  async (_what, early, answer, access) => {
    const ran = await onTerminal(early, [["[y/N] ", answer]]);
    expectSpawnExit(ran, 0, "the question");
    expect(ran.stdout).toContain(`access: ${access}`);
  },
);

test("Ctrl-C just before the question still stops the run", async () => {
  const ran = await onTerminal("", [
    ["raw true", "\u0003"],
    ["[y/N] ", "\n"],
  ]);
  expectSpawnExitNot(ran, 0, "Ctrl-C");
  expect(ran.stdout).not.toContain("access:");
});

test("with --dashboard-login the terminal is left alone, as a run in the background needs", async () => {
  const ran = await onTerminal("", [], ALICE);
  expectSpawnExit(ran, 0, "the option");
  expect(ran.stdout).toContain(`access: ${ALICE}`);
  expect(ran.stdout).not.toContain("raw ");
});

test("without a terminal only --dashboard-login with this machine's name gives access", async () => {
  const silent = await asked(undefined, named(ALICE));
  expect(silent.login).toBeUndefined();
  expect(silent.text).toContain("Nobody confirmed that this is them.");
  expect(silent.text).toContain(LATER);
  expect(
    (await asked(undefined, named(ALICE), "Alice@Example.com")).login,
  ).toBe(ALICE);
  for (const given of ["bob@example.com", ""])
    await expect(asked(undefined, named(ALICE), given)).rejects.toThrow(
      `the Tailscale name of this machine is ${ALICE}`,
    );
});

test.each([
  ["a tag", named("tagged-devices", ["tag:server"]), "has a tag"],
  ["a tag beside a login", named(ALICE, ["tag:server"]), "has a tag"],
  ["no login", named(undefined), "does not say whose machine"],
  ["a login in other letters", named("zoë@example.com"), "characters"],
])(
  "a machine with %s asks nothing and gives nobody access",
  async (_what, tailscale, reason) => {
    const { login, questions, text } = await asked("y", tailscale);
    expect({ login, questions }).toEqual({ login: undefined, questions: [] });
    expect(text).toContain(reason);
    expect(text).toContain(LATER);
    await expect(asked("y", tailscale, tailscale.login)).rejects.toThrow(
      reason,
    );
  },
);
