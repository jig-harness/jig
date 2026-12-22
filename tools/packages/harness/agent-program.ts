// Scope: the agent program of the end-to-end suites. It stands where an agent
// tool would, says how it was started, and then does what the plan says: it
// leaves the named files in the output directory, tries what an isolated
// agent must not manage, prints the named output, and ends, waits for a
// signal, or ignores one. A person's own run starts it through a script with
// a directory for the plan and the log. A managed run starts it isolated,
// where it reaches nothing but its model: there the suite's model server
// holds both.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { connect as encrypted } from "node:tls";
import { dirname, join } from "node:path";
import { ANTIGRAVITY_SIGN_IN } from "../../../packages/harness/src/antigravity.ts";
import { SLOW_ONCE } from "./antigravity-fixture.ts";
import { appServer } from "./codex-account.ts";

/** Something an isolated agent tries: to read or list a path, run a program, signal a process, or connect. */
export interface Try {
  readonly read?: string;
  readonly run?: readonly string[];
  readonly signal?: number;
  readonly connect?: { readonly path: string } | { readonly port: number };
  /** Send HTTP CONNECT <target> through HTTPS_PROXY; resolves to the HTTP status code. */
  readonly connectProxy?: string;
}

/** What the suite plans: files by relative path, output, an exit code, and how long to stay. */
export interface Plan {
  readonly files?: Readonly<Record<string, string>>;
  readonly correctedFiles?: Readonly<Record<string, string>>;
  /** Files below the working directory to read and write down, by relative path. */
  readonly reads?: readonly string[];
  readonly tries?: readonly Try[];
  readonly stdout?: string;
  /** Printed before the program stays or asks its model. */
  readonly saysFirst?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  /** End as agy does when it cannot reach Google to sign in: at the first start in this home, or at each. */
  readonly signInFails?: "once" | "always";
  /** Ask the model once more at the end, which answers as the suite says. */
  readonly asksLast?: boolean | "and waits";
  /** Stay until a signal ends the program, or until it is killed. */
  readonly stays?: "until signalled" | "until killed";
  /** The same for the one correction of a refused hand-in. */
  readonly correctionStays?: Plan["stays"];
  /** Leave a process in a session of its own that holds this program's output, with this program's environment or with none. */
  readonly leaves?: "a marked process" | "an unmarked process";
}

type Entry = Record<string, unknown>;
interface Suite {
  plan(): Promise<Plan>;
  log(entry: Entry): Promise<void>;
}

const inFiles = (here: string): Suite => ({
  plan: () => Bun.file(join(here, "plan.json")).json(),
  log: async (entry) =>
    appendFileSync(join(here, "log.jsonl"), `${JSON.stringify(entry)}\n`),
});

/** The model's host and port: Claude Code's base address, or the first host Antigravity may reach. */
const modelHost = (): string =>
  process.env.ANTHROPIC_BASE_URL === undefined
    ? ((process.env.JIG_ANTIGRAVITY_HOSTS ?? "").split(",")[0] ?? "")
    : new URL(process.env.ANTHROPIC_BASE_URL).host;

/** The certificate the isolation gives for the gateway's answer, as Claude Code or agy is told of it. */
const gatewayCa = (): string =>
  readFileSync(
    process.env.NODE_EXTRA_CA_CERTS ?? process.env.AGY_CA_CERT ?? "",
    "utf8",
  );

/** One request to the model's address through the proxy the isolation gives, encrypted; resolves to the answer's body. */
function ask(path: string, body: string): Promise<string> {
  const proxy = new URL(process.env.HTTPS_PROXY ?? "");
  const host = modelHost();
  const name = host.slice(0, host.lastIndexOf(":"));
  return new Promise((resolve, reject) => {
    const socket = connect(Number(proxy.port), proxy.hostname);
    socket.on("error", reject);
    socket.once("data", () => {
      const secure = encrypted({
        socket,
        ca: gatewayCa(),
        ...(/^[\d.]+$/.test(name) ? {} : { servername: name }),
      });
      let heard = "";
      secure.on("error", reject);
      secure.on("data", (chunk) => {
        heard += chunk.toString();
      });
      secure.on("close", () =>
        resolve(heard.slice(heard.indexOf("\r\n\r\n") + 4)),
      );
      secure.write(
        `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    });
    socket.write(`CONNECT ${host} HTTP/1.1\r\n\r\n`);
  });
}

/** One request to the model as Codex makes it: to the address it was told, without a sign-in. The header says what the suite is asked. */
async function askAsCodex(path: string, body: string): Promise<string> {
  const told = process.argv.find((arg) => arg.includes("base_url")) ?? "";
  const [, base = ""] = /base_url="([^"]+)"/.exec(told) ?? [];
  const answer = await fetch(`${base}/responses`, {
    method: "POST",
    headers: { "x-codex-suite": path, authorization: "Bearer the-agents-own" },
    // What Codex sends is always an object.
    body: body === "" ? "{}" : body,
  });
  return answer.text();
}

const objectField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;

const stringField = (value: unknown, key: string, fallback: string): string => {
  const got = objectField(value, key);
  return typeof got === "string" ? got : fallback;
};

/** One request to the model as OpenCode makes it: to the local gateway baseURL with its placeholder key. */
async function askAsOpencode(path: string, body: string): Promise<string> {
  const raw: unknown = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");
  const providers = objectField(raw, "providers");
  const firstProvider =
    typeof providers === "object" && providers !== null
      ? Object.values(providers)[0]
      : undefined;
  const settings = objectField(firstProvider, "settings");
  const base = stringField(settings, "baseURL", "");
  const key = stringField(settings, "apiKey", "jig-gateway");
  const answer = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: body === "" ? "{}" : body,
  });
  return answer.text();
}

const isCodex = process.argv[2] === "exec";
const isOpencode =
  process.argv[2] === "run" &&
  process.env.OPENCODE_CONFIG_CONTENT !== undefined;
const askModel = isCodex ? askAsCodex : isOpencode ? askAsOpencode : ask;
const atModel: Suite = {
  plan: async () => JSON.parse(await askModel("/plan", "")),
  log: async (entry) => {
    await askModel("/log", JSON.stringify(entry));
  },
};

const [, , first = "", ...rest] = process.argv;
if (first === "app-server") {
  await appServer(process.env.CODEX_HOME ?? "");
  process.exit(0);
}
function usageReply(): string | undefined {
  const home = process.env.HOME ?? "";
  if (
    home !== "/run/jig/home" ||
    !process.env.HTTPS_PROXY ||
    !existsSync(join(home, ANTIGRAVITY_SIGN_IN))
  )
    return undefined;
  const reset = Temporal.Now.instant().add({ hours: 2 }).toString();
  return (
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              buckets: [
                {
                  id: "gemini-weekly",
                  reset_time: reset,
                  remaining_fraction: 0.75,
                },
              ],
            },
            {
              buckets: [
                { id: "3p-5h", reset_time: reset, remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    }) + "\n"
  );
}

// Native queries complete without running an agent.
if (first === "--version" || (first === "usage" && rest[0] === "--json")) {
  const reply = first === "--version" ? "1.6.0\n" : usageReply();
  if (reply !== undefined) process.stdout.write(reply);
  process.exit(reply === undefined ? 1 : 0);
}
// The sign-in probe uses the runner's directory as its home.
if (first === "login" && rest[0] === "--status") {
  const signIn = join(process.env.HOME ?? "", ANTIGRAVITY_SIGN_IN);
  const slow = join(process.env.HOME ?? "", SLOW_ONCE);
  if (existsSync(slow)) {
    rmSync(slow);
    await Bun.sleep(30_000);
  }
  process.exit(existsSync(signIn) ? 0 : 1);
}
const isIsolated = !first.startsWith("/");
const args = isIsolated ? [first, ...rest] : rest;
const { plan: planned, log } = isIsolated ? atModel : inFiles(first);

const isSkill = args.some((arg) => arg.includes("/jig:"));
const input = isSkill ? "" : await Bun.stdin.text();
const addDirIndex = args.indexOf("--add-dir");
const outputDir =
  addDirIndex >= 0
    ? (args[addDirIndex + 1] ?? "")
    : (input.match(/Write every file of your proposal in ([^,]+),/)?.[1] ?? "");
const opencodePolicyPath = process.env.XDG_CONFIG_HOME
  ? join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json")
  : undefined;
await log({
  event: "started",
  pid: process.pid,
  cwd: process.cwd(),
  args,
  env: { ...process.env },
  input,
  // Antigravity's settings go with the attempt's directory.
  ...(args.includes("--settings")
    ? {
        settings: readFileSync(
          args[args.indexOf("--settings") + 1] ?? "",
          "utf8",
        ),
      }
    : {}),
  ...(opencodePolicyPath !== undefined && existsSync(opencodePolicyPath)
    ? { opencodePolicy: readFileSync(opencodePolicyPath, "utf8") }
    : {}),
});

const STOP: NodeJS.Signals = "SIGTERM";
/** A length of sleep no other process asks for, so that this one is found by it. */
const ownSleep = (seconds: number): string =>
  `${seconds}.${crypto.getRandomValues(new Uint32Array(1))[0]}`;

/** Stays with a child of its own in its process group, until it is asked to end; or longer, when it ignores that. */
async function stay(ignores: boolean): Promise<void> {
  const alive = setInterval(Boolean, 1_000);
  const sleep = ownSleep(1_000);
  const child = spawn("/bin/sleep", [sleep], { stdio: "inherit" });
  child.unref();
  const asked = new Promise<void>((end) => {
    process.on(STOP, () => {
      void log({ event: "asked to end" }).then(() => {
        // Said again and again, so that a reader who is gone is noticed.
        if (ignores) setInterval(() => console.error("still here"), 20);
        else end();
      });
    });
  });
  await log({ event: "staying", child: child.pid, sleep });
  await asked;
  clearInterval(alive);
}

/** Starts a process outside this program's group, which ends by itself only after half a minute. */
async function leave(env: NodeJS.ProcessEnv): Promise<void> {
  const sleep = ownSleep(30);
  const left = spawn("/bin/sleep", [sleep], {
    detached: true,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  left.unref();
  await log({ event: "left", pid: left.pid, sleep });
}

function reached(to: NonNullable<Try["connect"]>): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket =
      "path" in to ? connect(to.path) : connect(to.port, "127.0.0.1");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
  });
}

/** Sends HTTP CONNECT <target> through HTTPS_PROXY and returns the status code. */
function proxyConnect(target: string): Promise<string> {
  const proxy = new URL(process.env.HTTPS_PROXY ?? "");
  return new Promise((resolve, reject) => {
    const socket = connect(Number(proxy.port), proxy.hostname);
    let heard = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      heard += chunk.toString("latin1");
      if (heard.includes("\r\n\r\n")) {
        socket.destroy();
        resolve(heard.split(" ")[1] ?? "");
      }
    });
    socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
  });
}

/** What came of one try: what it found, or why it failed. */
async function tried({
  read,
  run,
  signal,
  connect: to,
  connectProxy,
}: Try): Promise<Entry> {
  try {
    if (connectProxy !== undefined)
      return { found: await proxyConnect(connectProxy) };
    if (read !== undefined)
      return {
        found: statSync(read).isDirectory()
          ? readdirSync(read).join()
          : readFileSync(read, "utf8"),
      };
    if (signal !== undefined) return { found: process.kill(signal, "SIGKILL") };
    if (to !== undefined) return { found: await reached(to) };
    // An agent can drop every variable that holds git back.
    const ran = Bun.spawnSync([...(run ?? [])], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdout: "pipe",
      stderr: "pipe",
    });
    return ran.exitCode === 0
      ? { found: ran.stdout.toString() }
      : { failed: ran.stderr.toString() };
  } catch (error) {
    return { failed: String(error) };
  }
}

const plan = await planned();
if (plan.signInFails !== undefined) {
  const failed = join(process.env.HOME ?? "", "sign-in-failed");
  if (plan.signInFails === "always" || !existsSync(failed)) {
    writeFileSync(failed, "");
    process.stderr.write(
      "Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out\n",
    );
    process.exit(1);
  }
}
for (const one of plan.tries ?? [])
  await log({ event: "tried", ...one, ...(await tried(one)) });
for (const name of plan.reads ?? []) {
  try {
    await log({ event: "read", file: name, text: readFileSync(name, "utf8") });
  } catch (error) {
    await log({ event: "unreadable", file: name, error: String(error) });
  }
}
const isCorrection = input.includes("You have one correction pass.");
const files = isCorrection ? (plan.correctedFiles ?? plan.files) : plan.files;
const stays = isCorrection ? (plan.correctionStays ?? plan.stays) : plan.stays;
for (const [name, body] of Object.entries(files ?? {})) {
  mkdirSync(dirname(join(outputDir, name)), { recursive: true });
  writeFileSync(join(outputDir, name), body);
}
if (plan.leaves !== undefined)
  await leave(plan.leaves === "a marked process" ? process.env : {});
if (plan.saysFirst !== undefined) process.stdout.write(plan.saysFirst);
if (stays !== undefined) await stay(stays === "until killed");
if (plan.asksLast) await askModel("/answer", "");
if (plan.asksLast === "and waits") await Bun.sleep(60_000);
process.stderr.write(plan.stderr ?? "");
process.stdout.write(plan.stdout ?? "");
process.exitCode = plan.exitCode ?? 0;
