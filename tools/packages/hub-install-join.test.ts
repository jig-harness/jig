// Scope: the installer's step that lets this machine join its own Hub. The Hub,
// its commands and the joining dispatcher are the built programs, and the step
// runs as a process of its own, so that it can be killed anywhere. Tailscale's
// answer is a stand-in, and every account is this one.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import {
  expectSpawnExit,
  expectSpawnExited,
  expectSpawnExitNot,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../packages/protocol/src/host-proof.ts";
import { confirmJoin } from "../hub-install/join-answer.ts";
import { DEFAULT_LAYOUT, pathsOf } from "../hub-install/layout.ts";
import { FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { type Program, withProgram } from "./hub-program-install.ts";

const TOOLS = join(import.meta.dir, "../hub-install");
const ORIGIN = "https://machine.example.ts.net:8450";
const REPOSITORY = "Acme/App";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PAST_HOLD = 7 * MINUTE;
const SCOPE = { repositories: ["acme/app"], queues: ["default"] };

/** The step as the root program runs it. It notes each command of the Hub and
 * each `status`, and kills itself beside one when told to. */
const STEP = `
import { appendFileSync, existsSync } from "node:fs";
import { runCommand } from ${JSON.stringify(join(TOOLS, "commands.ts"))};
import { finishSetup } from ${JSON.stringify(join(TOOLS, "finish.ts"))};
const { tailscale, notes, kill, pause, options } = JSON.parse(process.argv[2]);
const end = () => process.kill(process.pid, "SIGKILL");
const runner = (command, how) => {
  if (command[0] === "tailscale")
    return { exitCode: 0, stdout: JSON.stringify(tailscale), stderr: "" };
  const at = command.findIndex((part) => part.endsWith("/main.js"));
  const args = command.slice(at + 1);
  appendFileSync(notes, JSON.stringify(args) + "\\n");
  if (kill === "before " + args[0]) end();
  while (pause === args[0] && !existsSync("go-on")) Bun.sleepSync(20);
  const ran = runCommand(command, how);
  if (kill === "after " + args[0] && ran.exitCode === 0) end();
  return ran;
};
try {
  await finishSetup({ ...options, runner });
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
`;

/** Loaded into the join alone. What happens to it stands in the file `fault`. */
const JOIN_FAULTS = `
const fs = require("node:fs");
const timers = require("node:timers/promises");
const { dlopen } = require("bun:ffi");
const at = (name) => __dirname + "/" + name;
if (process.argv.includes("join")) {
  fs.writeFileSync(at("join.pid"), String(process.pid));
  const fault = fs.existsSync(at("fault")) ? fs.readFileSync(at("fault"), "utf8") : "";
  const { openSync, renameSync } = fs;
  const sleep = timers.setTimeout;
  const gone = () => {
    process.kill(process.ppid, "SIGKILL");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  };
  const full = () => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  };
  const isFolder = (path) => String(path).endsWith("/dispatcher");
  if (fault === "killed while it saves" || fault === "nothing is saved")
    fs.openSync = (path, ...rest) => {
      if (String(path).endsWith("hub.json.next")) (fault.startsWith("killed") ? gone : full)();
      return openSync(path, ...rest);
    };
  if (fault === "killed once it saved")
    fs.renameSync = (...paths) => {
      renameSync(...paths);
      gone();
    };
  if (fault === "saved, and the disk complains")
    fs.openSync = (path, ...rest) => (isFolder(path) ? full() : openSync(path, ...rest));
  if (fault === "asleep")
    timers.setTimeout = async (ms, ...rest) => {
      while (!fs.existsSync(at("wake"))) await sleep(50);
      return await sleep(ms, ...rest);
    };
  if (fault === "outlives the installer")
    dlopen("libc.so.6", { prctl: { args: ["int", "u64"], returns: "int" } }).symbols.prctl(1, 0n);
  if (fault === "the Hub is stopped") {
    const hub = Number(fs.readFileSync(at("hub.pid"), "utf8"));
    process.kill(hub, "SIGSTOP");
    setTimeout(() => process.kill(hub, "SIGCONT"), 4_000).unref();
  }
  const shown = { "another signing key": "keyFingerprint", "another encryption key": "encryptionKeyFingerprint" }[fault];
  if (shown) {
    const { log } = console;
    console.log = (line) =>
      log(line.replace(new RegExp('("' + shown + '":"sha256:)[0-9a-f]{64}'), "$1" + "0".repeat(64)));
  }
}
`;

const TAILSCALE = {
  BackendState: "Running",
  Self: { DNSName: "machine.example.ts.net.", UserID: 7 },
  User: { "7": { LoginName: "alice@example.com" } },
};

interface StepInput {
  /** What `--join` names. Left out, it is the repository. */
  readonly join?: string | null;
  readonly repository?: string;
  /** Where the step kills itself, such as "before approve". */
  readonly kill?: string;
  /** The Hub's command that waits until the file `go-on` is there. */
  readonly pause?: string;
  /** What happens to the join. */
  readonly fault?: string;
}

interface Listed {
  readonly hostId: string;
  readonly label: string;
  readonly status: string;
  readonly keyFingerprint: string;
}

const isAlive = (pid: number) => {
  try {
    // A killed child that nobody has waited for yet runs no more.
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
};

async function until(what: string, isSo: () => boolean | Promise<boolean>) {
  const end = performance.now() + 20_000;
  while (!(await isSo())) {
    if (performance.now() > end) throw new Error(`waited in vain: ${what}`);
    await Bun.sleep(20);
  }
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
    agentsHome: join(cwd, "agents"),
    runDir: join(cwd, "run"),
    lockFile: join(cwd, "lock", "install.lock"),
  };
  const paths = pathsOf(layout);
  for (const dir of [layout.etcDir, layout.hubHome, layout.runDir])
    mkdirSync(dir, { mode: 0o755 });
  mkdirSync(paths.dispatcherDir, { recursive: true, mode: 0o700 });
  copyFileSync(config.signingKeyFile, paths.signingKey);
  chmodSync(paths.signingKey, 0o600);
  const installed = join(cwd, "a".repeat(40));
  symlinkSync(cwd, installed);
  writeFileSync(join(cwd, "step.ts"), STEP);
  writeFileSync(join(cwd, "join-faults.js"), JOIN_FAULTS);
  writeFileSync(
    join(cwd, "hub-pid.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(join(cwd, "hub.pid"))}, String(process.pid));`,
  );
  // The programs share the test's clock, as one machine's do.
  const bun = join(cwd, "bun");
  writeFileSync(
    bun,
    `#!/bin/sh\nexec '${process.execPath}' --preload '${cwd}/clock.js' --preload '${cwd}/join-faults.js' "$@"\n`,
    { mode: 0o755 },
  );
  const notes = join(cwd, "notes");
  const account = {
    name: "tester",
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    home: layout.hubHome,
  };

  function begin({
    join: named = REPOSITORY,
    repository = REPOSITORY,
    kill,
    pause,
    fault,
  }: StepInput = {}) {
    writeFileSync(join(cwd, "fault"), fault ?? "");
    const input = {
      tailscale: TAILSCALE,
      notes,
      kill,
      pause,
      options: {
        installed,
        repository,
        ...(named === null ? {} : { join: named }),
        layout,
        accounts: { hub: account, agents: account },
        bun,
      },
    };
    const step = [process.execPath, "--no-env-file", ...clock.preload];
    return Bun.spawn([...step, "step.ts", JSON.stringify(input)], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
  }

  /** Run the step to its end, which is this code, and give what it said. */
  async function step(input?: StepInput, code: number | "killed" = 0) {
    const child = begin(input);
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    const isKilled = child.signalCode === "SIGKILL";
    const ended = { exitCode: isKilled ? null : exitCode, stdout, stderr };
    if (code === "killed") expectSpawnKilled(ended, "the step");
    else expectSpawnExit(ended, code, "the step");
    return stdout + stderr;
  }

  /** One of the built programs, as an administrator starts it. */
  async function run(program: "hub" | "dispatcher", args: readonly string[]) {
    const command = [
      bun,
      "--no-env-file",
      "--no-install",
      `${program}/main.js`,
    ];
    const child = Bun.spawn([...command, ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0, args.join(" "));
    return JSON.parse(stdout);
  }
  const hub = (command: string, ...args: readonly string[]) =>
    run("hub", [command, paths.hubConfig, ...args]);
  const hosts = (): Promise<Listed[]> => hub("hosts");
  const sent = (): string[][] =>
    existsSync(notes)
      ? readFileSync(notes, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const recordPath = join(layout.etcDir, "join.json");

  return {
    cwd,
    layout,
    paths,
    overrides,
    begin,
    step,
    run,
    hub,
    hosts,
    sent,
    active: async () =>
      (await hosts()).filter(({ status }) => status === "active"),
    sentAs: (name: string) => sent().filter(([command]) => command === name),
    record: () =>
      existsSync(recordPath)
        ? JSON.parse(readFileSync(recordPath, "utf8"))
        : undefined,
    recordPath,
    enrollment: join(paths.dispatcherDir, "hub.json"),
    joinPid: () => Number(readFileSync(join(cwd, "join.pid"), "utf8")),
    wake: () => writeFileSync(join(cwd, "wake"), ""),
  };
}

type Installation = ReturnType<typeof installation>;
type Listeners = Parameters<Parameters<Program["serve"]>[0]>[0];
type Walk = (
  at: Installation,
  program: Program,
  listeners: Listeners,
) => Promise<void>;

/** The Hub's feed on the private socket of an installation. */
function feedSocket({ paths }: Installation, feed: string) {
  rmSync(paths.feedSocket, { force: true });
  const server = Bun.serve({
    unix: paths.feedSocket,
    fetch: (request) => fetch(new URL(new URL(request.url).pathname, feed)),
  });
  return { [Symbol.dispose]: () => void server.stop(true) };
}

/** Serve the installation's Hub, at the ports of `as` if there are any. */
async function serve(
  at: Installation,
  program: Program,
  walk: (listeners: Listeners) => Promise<void>,
  as?: Listeners,
) {
  const portOf = (name: keyof Listeners, from: Listeners) => ({
    hostname: "127.0.0.1",
    port: Number(new URL(from[name]).port),
  });
  const allOf = (from: Listeners) => ({
    webhooks: portOf("webhooks", from),
    host: portOf("host", from),
    feed: portOf("feed", from),
    auth: portOf("auth", from),
  });
  await program.serve(
    async (listeners) => {
      const document = { ...program.config, ...at.overrides };
      writeFileSync(
        at.paths.hubConfig,
        JSON.stringify({ ...document, listeners: allOf(listeners) }),
      );
      using _feed = feedSocket(at, listeners.feed);
      await walk(listeners);
    },
    {
      overrides: { ...at.overrides, ...(as && { listeners: allOf(as) }) },
      preload: "./hub-pid.js",
    },
  );
}

/** A new Hub. Its clock stands `startMs` after its first start. */
async function withHub(startMs: number, walk: Walk) {
  await withProgram(async (program) => {
    const at = installation(program);
    program.run("provision", at.overrides);
    await serve(at, program, async (listeners) => {
      program.clock.set(startMs);
      await walk(at, program, listeners);
    });
  });
}

/** One active machine, which is this one, with what this step asks for. */
async function expectJoined(at: Installation) {
  const active = await at.active();
  const record = at.record();
  expect(active).toMatchObject([
    {
      hostId: record.hostId,
      keyFingerprint: record.keyFingerprint,
      role: "dispatcher",
      totalSlots: 1,
      ownerEligible: false,
      scope: SCOPE,
    },
  ]);
  expect(record).toMatchObject({ version: 1, state: "joined", scope: SCOPE });
  const { mode, uid } = statSync(at.recordPath);
  expect({ mode: mode & 0o777, uid }).toEqual({
    mode: 0o600,
    uid: process.getuid?.() ?? 0,
  });
  const status = ["status", "--instance", "hub", "--state"];
  expect(
    await at.run("dispatcher", [...status, at.paths.dispatcherDir]),
  ).toMatchObject({ hostId: record.hostId });
  for (const approval of at.sentAs("approve"))
    expect(approval).not.toContain("--owner-eligible");
  expect(isAlive(at.joinPid())).toBe(false);
  return record;
}

test("a run waits for the rest of the six minutes, joins once, and then nothing runs", async () => {
  await withHub(0, async (at, { clock }) => {
    const child = at.begin();
    const output = child.stdout.getReader();
    let text = new TextDecoder().decode((await output.read()).value);
    expect(text).toMatch(
      /^Waiting for the six minutes to end \([0-6]:[0-5]\d left\)\n$/,
    );
    expect(at.record()).toBeUndefined();
    clock.set(PAST_HOLD);
    for (;;) {
      const { done, value } = await output.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const errors = await child.stderr.text();
    expect({ code: await child.exited, errors }).toEqual({
      code: 0,
      errors: "",
    });
    const record = await expectJoined(at);
    expect(
      text,
    ).toContain(`This machine asks to join with the code ${record.userCode}
      signing key     ${record.keyFingerprint}
      encryption key  ${record.encryptionKeyFingerprint}
`);
    expect(text).toMatch(
      new RegExp(
        `  ok  this machine has joined for Acme/App as .+ \\(${record.hostId}\\), until .+ UTC\n      This run started no agent and no service for it\\.\n$`,
      ),
    );

    // Another run only looks, with and without the option.
    for (const input of [{}, { join: null }])
      expect(await at.step(input)).toContain(`(${record.hostId}), until `);
    expect(await expectJoined(at)).toEqual(record);
    for (const name of ["approve", "joins"])
      expect(at.sentAs(name)).toHaveLength(1);
    expect(at.sentAs("revoke")).toEqual([]);

    // Nothing of this installation runs but the Hub.
    const hub = readFileSync(join(at.cwd, "hub.pid"), "utf8");
    const running = readdirSync("/proc").filter((pid) => {
      if (!/^\d+$/.test(pid) || pid === hub) return false;
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(at.cwd);
      } catch {
        return false;
      }
    });
    expect(running).toEqual([]);
  });
}, 90_000);

test("without a yes the machine does not join, and another repository is refused", async () => {
  await withHub(PAST_HOLD, async (at) => {
    expect(await at.step({ join: null })).toBe("");
    expect(await at.step({ join: "acme/other" }, 2)).toBe(
      '--join names "acme/other", but this installation is for Acme/App\n',
    );
    expect(at.sentAs("joins")).toEqual([]);
    expect(await at.hub("joins")).toEqual([]);
    expect(at.record()).toBeUndefined();
  });
}, 90_000);

/** Where a run is killed, and what the Hub then holds. */
const KILLS: readonly (readonly [string, StepInput, object])[] = [
  ["before the record", { kill: "before joins" }, { active: 0 }],
  [
    "once the record is written",
    { kill: "before approve" },
    { active: 0, state: "open" },
  ],
  [
    "once approved, with no ID here",
    { kill: "after approve", fault: "asleep" },
    { active: 0, state: "open" },
  ],
  [
    "once enrolled, before it is saved",
    { fault: "killed while it saves" },
    { active: 1, state: "open" },
  ],
  [
    "once saved, with the record open",
    { fault: "killed once it saved" },
    { active: 1, state: "open" },
  ],
  [
    "before the last look",
    { kill: "before status" },
    { active: 1, state: "open" },
  ],
  [
    "after the last look",
    { kill: "after status" },
    { active: 1, state: "open" },
  ],
];

test.each(KILLS)(
  "killed %s, the next run ends with this one machine",
  async (_where, input, left) => {
    await withHub(PAST_HOLD, async (at) => {
      await at.step(input, "killed");
      await until("the join ends", () => !isAlive(at.joinPid()));
      const active = await at.active();
      const record = at.record();
      expect({
        active: active.length,
        ...(record && { state: record.state }),
      }).toEqual(left as never);
      const isSaved = existsSync(at.enrollment);
      const text = await at.step();
      const after = await expectJoined(at);
      expect(text).toContain("  ok  this machine has joined");
      // A machine that saved its credential keeps it, and any other is ended.
      expect(after.hostId === active[0]?.hostId).toBe(isSaved);
      expect(at.sentAs("revoke")).toHaveLength(
        active.length === 1 && !isSaved ? 1 : 0,
      );
    });
  },
  90_000,
);

test("killed between the approval and its use, the next run withdraws the approval by its ID", async () => {
  await withHub(PAST_HOLD, async (at) => {
    const child = at.begin({ fault: "asleep" });
    await until("the record has the ID", () => at.record()?.hostId);
    const pid = at.joinPid();
    expect(isAlive(pid)).toBe(true);
    // No second run begins beside it.
    expect(await at.step({ fault: "asleep" }, 2)).toBe(
      "Another hub installer is running\n",
    );
    child.kill("SIGKILL");
    await child.exited;
    await until("the join ends", () => !isAlive(pid));
    const { hostId } = at.record();
    expect(await at.hosts()).toEqual([]);
    // Killed in the clearing up too, it begins again there.
    await at.step({ kill: "before revoke" }, "killed");
    await at.step({ kill: "after revoke" }, "killed");
    await at.step();
    expect(at.sentAs("revoke").map((args) => args.at(-1))).toEqual([
      hostId,
      hostId,
      hostId,
    ]);
    expect((await expectJoined(at)).hostId).not.toBe(hostId);
  });
}, 90_000);

test("no run begins beside a join that outlived its installer", async () => {
  await withHub(PAST_HOLD, async (at) => {
    const child = at.begin({ fault: "outlives the installer" });
    await until("the join is asked for", () => at.sentAs("joins").length > 0);
    child.kill("SIGKILL");
    await child.exited;
    const pid = at.joinPid();
    expect(isAlive(pid)).toBe(true);
    expect(await at.step({}, 2)).toBe(
      "The join of an earlier run is still ending. Wait a moment. Run the same command again\n",
    );
    process.kill(pid, "SIGKILL");
    await until("the join ends", () => !isAlive(pid));
    await at.step();
    await expectJoined(at);
  });
}, 90_000);

test.each([
  ["nothing is saved", 1],
  ["saved, and the disk complains", 0],
])(
  "when the join cannot say how it ended (%s), the next run settles it",
  async (fault, revoked) => {
    await withHub(PAST_HOLD, async (at) => {
      const text = await at.step({ fault }, 2);
      expect(text).toContain(
        "The Hub may have recorded this machine, and the join did not end well here. Run the same command again: it settles that first",
      );
      const [first, ...others] = await at.active();
      expect(others).toEqual([]);
      await at.step();
      const { hostId } = await expectJoined(at);
      expect(at.sentAs("revoke")).toHaveLength(revoked);
      expect(hostId === first?.hostId).toBe(revoked === 0);
    });
  },
  90_000,
);

test("a wrong fingerprint of the Hub or of either key gets no approval", async () => {
  await withHub(PAST_HOLD, async (at) => {
    for (const fault of ["another signing key", "another encryption key"])
      expect(await at.step({ fault }, 2)).toMatch(
        /What the Hub holds under the code [A-Z0-9]{8} is not the join of this machine\. Nothing was approved\./,
      );
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(
      at.paths.signingKey,
      privateKey.export({ type: "pkcs8", format: "pem" }),
    );
    expect(await at.step({}, 2)).toContain("This machine did not join: ");
    expect(at.sentAs("approve")).toEqual([]);
    expect(at.record()).toBeUndefined();
    expect(await at.hosts()).toEqual([]);
  });
}, 90_000);

/** Another program that asks to join, with this machine's own label. */
async function otherJoin(at: Installation, host: string, state = "other") {
  const key = createPrivateKey(readFileSync(at.paths.signingKey));
  const fingerprint = keyFingerprint(wirePublicKey(createPublicKey(key)));
  const scope = join(at.cwd, "other-scope.json");
  writeFileSync(scope, JSON.stringify(SCOPE));
  const child = Bun.spawn(
    [
      join(at.cwd, "bun"),
      ...["--no-env-file", "--no-install", "dispatcher/main.js", "join"],
      ...["--hub", new URL(host).origin, "--instance", "hub"],
      ...["--fingerprint", fingerprint, "--scope", scope],
      ...["--state", join(at.cwd, state)],
    ],
    { cwd: at.cwd, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  const reader = child.stdout.getReader();
  const line = new TextDecoder().decode((await reader.read()).value);
  reader.releaseLock();
  return {
    notice: JSON.parse(line),
    child,
    async [Symbol.asyncDispose]() {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

const approvalOf = (notice: Record<string, string>) => [
  notice.userCode ?? "",
  ...["--key-fingerprint", notice.keyFingerprint ?? ""],
  ...["--encryption-key-fingerprint", notice.encryptionKeyFingerprint ?? ""],
];

test("another open join with the same label is neither approved nor ended", async () => {
  await withHub(PAST_HOLD, async (at, _program, { host }) => {
    await using other = await otherJoin(at, host);
    await at.step();
    await expectJoined(at);
    const [open, ...rest] = await at.hub("joins");
    expect(rest).toEqual([]);
    expect(open).toMatchObject({ ...pick(other.notice), status: "pending" });
    expect(at.sentAs("approve").flat()).not.toContain(other.notice.userCode);
    expect(at.sentAs("approve")).toHaveLength(1);
  });
}, 90_000);

const pick = ({ userCode, keyFingerprint: key }: Record<string, string>) => ({
  userCode,
  keyFingerprint: key,
});

test("another active machine stops the run, is named, and stays", async () => {
  await withHub(PAST_HOLD, async (at, _program, { host }) => {
    await using other = await otherJoin(at, host);
    const { hostId } = await at.hub("approve", ...approvalOf(other.notice));
    await expectSpawnExited(other.child, 0);
    await at.hub("rename-host", hostId, "the other one");
    const text = await at.step({}, 2);
    expect(text).toContain(
      `Another machine is active at this Hub: the other one (${hostId}). This installation is for one machine`,
    );
    expect(text).toContain(
      `main.js revoke ${at.paths.hubConfig} host ${hostId}`,
    );
    expect(at.record()).toBeUndefined();
    expect(at.sentAs("joins")).toEqual([]);

    expect(await at.active()).toMatchObject([{ hostId }]);
  });
}, 90_000);

test("another machine that joins while this one asks stops the approval", async () => {
  await withHub(PAST_HOLD, async (at, _program, { host }) => {
    const child = at.begin({ pause: "joins" });
    await until("this machine asks", () => at.sentAs("joins").length > 0);
    await using other = await otherJoin(at, host);
    const { hostId } = await at.hub("approve", ...approvalOf(other.notice));
    await until(
      "the other machine is active",
      async () => (await at.active()).length === 1,
    );
    writeFileSync(join(at.cwd, "go-on"), "");
    expect(await child.stderr.text()).toContain(`(${hostId})`);
    await expectSpawnExited(child, 2);
    expect(await at.step({}, 2)).toContain(`(${hostId})`);
    for (const name of ["approve", "revoke"])
      expect(at.sentAs(name)).toEqual([]);
    expect(await at.active()).toMatchObject([{ hostId }]);
  });
}, 90_000);

test("a machine that somebody ended at the Hub stays out until its file is gone", async () => {
  await withHub(PAST_HOLD, async (at) => {
    await at.step();
    const { hostId } = await expectJoined(at);
    const other = { join: "acme/other", repository: "acme/other" };
    expect(await at.step(other)).toMatch(/ joined as .*\n +This is not what/);
    await at.hub("revoke", "host", hostId);
    const text = await at.step();
    expect(text).toContain(
      "  --  this machine had joined, and someone ended that at the Hub. This run leaves it so.",
    );
    expect(text).toContain("dispatcher/main.js leave --instance hub --state ");
    expect(text).not.toContain("  ok  this machine");
    expect(await at.active()).toEqual([]);
    const leave = ["leave", "--instance", "hub", "--state"];
    await at.run("dispatcher", [...leave, at.paths.dispatcherDir]);
    await at.step();
    expect((await expectJoined(at)).hostId).not.toBe(hostId);
  });
}, 90_000);

test("after the 90 days a run says so, and joins again once the old key is gone", async () => {
  await withHub(PAST_HOLD, async (at, { clock }) => {
    await at.step();
    const { hostId } = await expectJoined(at);
    clock.set(PAST_HOLD + 89 * DAY);
    expect(await at.step()).toContain(`(${hostId}), until `);
    clock.set(PAST_HOLD + 91 * DAY);
    const text = await at.step();
    expect(text).toMatch(
      /^ {2}-- {2}the time of this machine at the Hub ended on .+ UTC\. This run does not renew it\.\n/,
    );
    const leave = ["leave", "--instance", "hub", "--state"];
    await at.run("dispatcher", [...leave, at.paths.dispatcherDir]);
    await at.step();
    expect((await expectJoined(at)).hostId).not.toBe(hostId);
  });
}, 90_000);

test("a key of the Hub before this one stays, and the machine joins once it is gone", async () => {
  let kept: string[] = [];
  await withHub(PAST_HOLD, async (at) => {
    await at.step();
    kept = [at.recordPath, at.enrollment].map((p) => readFileSync(p, "utf8"));
  });
  await withHub(PAST_HOLD, async (at) => {
    for (const path of [at.recordPath, at.enrollment])
      writeFileSync(path, kept.shift() ?? "", { mode: 0o600 });
    const text = await at.step({}, 2);
    expect(text).toContain('"If the Hub does not confirm the key" in ');
    expect(text).not.toContain("rm --");
    rmSync(at.enrollment);
    await at.step();
    await expectJoined(at);
  });
}, 90_000);

test("a record that this step did not write stops the run", async () => {
  await withHub(PAST_HOLD, async (at) => {
    for (const [text, mode] of [
      ["{}", 0o600],
      ["half a rec", 0o600],
      [JSON.stringify({ version: 1 }), 0o644],
    ] as const) {
      rmSync(at.recordPath, { force: true });
      writeFileSync(at.recordPath, text, { mode });
      expect(await at.step({}, 2)).toContain("join.json is not ");
    }
    expect(at.sentAs("hosts")).toEqual([]);
  });
}, 90_000);

test("the Hub may be too busy to answer while the machine asks", async () => {
  await withHub(PAST_HOLD, async (at) => {
    await at.step({ fault: "the Hub is stopped" });
    await expectJoined(at);
  });
}, 90_000);

test("the Hub may start again between the approval and its use", async () => {
  await withProgram(async (program) => {
    const at = installation(program);
    program.run("provision", at.overrides);
    let child: ReturnType<typeof at.begin> | undefined;
    let first: Listeners | undefined;
    await serve(at, program, async (listeners) => {
      program.clock.set(PAST_HOLD);
      child = at.begin({ fault: "asleep" });
      await until("the record has the ID", () => at.record()?.hostId);
      first = listeners;
    });
    await serve(
      at,
      program,
      async () => {
        at.wake();
        const [text, errors] = await Promise.all([
          child?.stdout.text(),
          child?.stderr.text(),
        ]);
        expect({ code: await child?.exited, errors }).toEqual({
          code: 0,
          errors: "",
        });
        expect(text).toContain("  ok  this machine has joined");
        await expectJoined(at);
      },
      first,
    );
  });
}, 90_000);

const QUESTION =
  "This machine joins for acme/app. Join? It may then take work for this repository, one agent at a time, for 90 days. This starts no agent. [y/N] ";
const LATER = `sudo ${process.execPath} --no-env-file tools/hub-install/finish-privileged.ts --installed /opt/jig/copy --repository acme/app --join acme/app`;

/** The question as the person sees it, and whether the machine joins. */
async function asked(answer: string | undefined, given?: string) {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
  });
  const questions: string[] = [];
  const prompter = {
    ask: async (question: string) => {
      questions.push(question);
      return answer ?? "";
    },
    secret: () => Promise.reject(new Error("no secret is asked")),
  };
  try {
    const joins = await confirmJoin({
      installed: "/opt/jig/copy",
      repository: "acme/app",
      given,
      prompter: answer === undefined ? undefined : prompter,
    });
    return { joins, questions, text: printed.join("\n") };
  } finally {
    log.mockRestore();
  }
}

test("the question names the repository, and only a yes counts", async () => {
  for (const yes of ["y", "Yes", " yes "])
    expect(await asked(yes)).toEqual({
      joins: true,
      questions: [QUESTION],
      text: "",
    });
  for (const no of ["", "n", "no", "yesterday", "acme/app"]) {
    const { joins, questions, text } = await asked(no);
    expect({ no, joins, questions }).toEqual({
      no,
      joins: false,
      questions: [QUESTION],
    });
    expect(text).toContain("Nobody said yes, so this run joins no machine.");
    expect(text).toContain(LATER);
  }
});

test("without a terminal only --join with this repository says yes", async () => {
  const silent = await asked(undefined);
  expect(silent.joins).toBe(false);
  expect(silent.text).toContain(LATER);
  expect(await asked(undefined, "Acme/App")).toEqual({
    joins: true,
    questions: [],
    text: "",
  });
  for (const given of ["acme/other", "app", ""])
    await expect(asked(undefined, given)).rejects.toThrow(
      "but this installation is for acme/app",
    );
});

/** Both questions on a real terminal, one after the other. Each answer is
 * typed once its text is there, in order. */
async function onTerminal(
  answers: readonly (readonly [string, string])[],
  given?: { readonly login: string; readonly join?: string },
) {
  const program = `
import { confirmDashboardLogin } from ${JSON.stringify(join(TOOLS, "access-answer.ts"))};
import { prompterFor } from ${JSON.stringify(join(TOOLS, "answers.ts"))};
import { confirmJoin } from ${JSON.stringify(join(TOOLS, "join-answer.ts"))};
const setRaw = process.stdin.setRawMode.bind(process.stdin);
let times = 0;
process.stdin.setRawMode = (on) => {
  const stdin = setRaw(on);
  if (on) process.stdout.write("raw " + (times += 1) + "\\n");
  return stdin;
};
const about = { installed: "/opt/jig/copy", repository: "acme/app", prompter: prompterFor({}) };
const given = ${JSON.stringify(given ?? {})};
console.log("building");
await Bun.sleep(300);
const tailscale = { login: "alice@example.com", tagged: false };
const login = await confirmDashboardLogin({ ...about, tailscale, given: given.login });
console.log("access:", login ?? "nobody");
console.log("joins: " + (await confirmJoin({ ...about, given: given.join })));
process.exit(0);
`;
  const left = [...answers];
  let seen = "";
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", program], {
    timeout: 20_000,
    terminal: {
      data(terminal, data) {
        seen += new TextDecoder().decode(data);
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

const FIRST = "signed in with it. [y/N] ";
const SECOND = "This starts no agent. [y/N] ";

test.each([
  ["a yes, then a yes", "y\n", "y\n", true],
  ["two yeses at once, then Enter", "y\ny\n", "\n", false],
  ["a yes and a y without Enter, then Enter", "y\ny", "\n", false],
  ["two yeses at once, then a yes", "y\ny\n", "y\n", true],
])(
  "an answer typed before the question does not count: %s",
  async (_what, first, second, joins) => {
    const ran = await onTerminal([
      [FIRST, first],
      [SECOND, second],
    ]);
    expectSpawnExit(ran, 0, "the questions");
    expect(ran.stdout).toContain("access: alice@example.com");
    expect(ran.stdout).toContain(`joins: ${joins}`);
  },
);

test("a yes typed while the installer builds does not count", async () => {
  const ran = await onTerminal(
    [
      ["building", "y\n"],
      [SECOND, "\n"],
    ],
    { login: "alice@example.com" },
  );
  expectSpawnExit(ran, 0, "the question about the join");
  expect(ran.stdout).toContain("joins: false");
});

test("Ctrl-C just before the question still stops the run", async () => {
  const ran = await onTerminal([
    [FIRST, "\n"],
    // The first question has put the terminal in this state twice.
    ["raw 3", "\u0003"],
    [SECOND, "y\n"],
  ]);
  expectSpawnExitNot(ran, 0, "Ctrl-C");
  expect(ran.stdout).toContain("access: nobody");
  expect(ran.stdout).not.toContain("joins:");
});

test("with the options the terminal is left alone, as a run in the background needs", async () => {
  const ran = await onTerminal([], {
    login: "alice@example.com",
    join: "acme/app",
  });
  expectSpawnExit(ran, 0, "the options");
  expect(ran.stdout).toContain("joins: true");
  expect(ran.stdout).not.toContain("raw ");
});
