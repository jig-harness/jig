// Scope: the world of the harness's end-to-end suite: the real program,
// compiled once; a release of it signed with a generated key; a copy of the
// plugin, a clean home and a checkout outside this repository; an agent
// program that does what it is told; a forge on a loopback address that
// remembers what it was asked; and a PATH on which every program a careless
// harness might look up records that it was run.
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, isShipped } from "../../plugin/artifact.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { certificateFor } from "../../../packages/harness/src/held-hosts.ts";
import type { ReleaseManifest } from "../../../packages/harness/src/manifest.ts";
import type { InstallationRecord } from "../../../packages/harness/src/record.ts";
import type { ToolId } from "../../../packages/harness/src/tools.ts";
import { writeSignIn } from "./codex-account.ts";
import {
  buildName,
  lockedTool,
  makeRelease,
  ReleaseError,
  signedManifest,
} from "./release.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const AGENT_PROGRAM = join(import.meta.dir, "agent-program.ts");

/** The forge the checkout's remote names, and the repository on it. */
export const FORGE_HOST = "forge.example";
export const REPOSITORY = { owner: "acme", name: "app", id: 1001 };

export interface ForgeAnswer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A forge that answers what it was given, 404 otherwise, and remembers every request. */
export function startForge() {
  const answers = new Map<string, ForgeAnswer>();
  const requests: { path: string; authorization: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      requests.push({
        path,
        authorization: request.headers.get("authorization"),
      });
      const answer = answers.get(path) ?? {
        status: 404,
        body: { message: "Not Found" },
      };
      return Response.json(answer.body ?? {}, {
        status: answer.status,
        headers: answer.headers ?? {},
      });
    },
  });
  return {
    answers,
    requests,
    apiBase: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

/**
 * The model's address for isolated agents, which reach nothing else: it gives
 * out the plan and remembers what they say.
 */
function startModel(dir: string) {
  // Encrypted as the model's own address is: the harness's gateway asks it anew.
  const { key, cert } = certificateFor(["127.0.0.1"]);
  const certFile = join(dir, "model.pem");
  writeFileSync(certFile, cert);
  const model = {
    plan: "{}",
    log: [] as Record<string, unknown>[],
    /** What an agent's last question is answered with. */
    answer: {
      status: 200,
      body: {} as unknown,
      headers: {} as Record<string, string>,
    },
    /** The headers of every request Codex's way passed on. */
    asked: [] as Record<string, string>[],
  };
  const fetch = async (request: Request): Promise<Response> => {
    const body = await request.text();
    const { pathname } = new URL(request.url);
    const fromCodex = pathname === "/codex/responses";
    if (fromCodex) model.asked.push(Object.fromEntries(request.headers));
    const what = fromCodex ? request.headers.get("x-codex-suite") : pathname;
    if (what === "/log") model.log.push(JSON.parse(body));
    if (what === "/answer") {
      const { body: said, status, headers } = model.answer;
      // Text is an answer in events, as Codex's service gives it.
      return typeof said === "string"
        ? new Response(said, { status, headers })
        : Response.json(said, { status, headers });
    }
    return new Response(model.plan);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key, cert },
    fetch,
  });
  // Codex's way asks an address on this machine without the encryption.
  const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  return Object.assign(model, {
    /** The same address as the harness is told of for Codex. */
    codexUrl: `http://127.0.0.1:${plain.port}/codex`,
    url: `https://127.0.0.1:${server.port}`,
    /** The certificate the harness trusts it by. */
    certFile,
    stop: () => {
      server.stop(true);
      plain.stop(true);
    },
  });
}

/** The fake sign-in Claude Code is given; its startup records hold it. */
export const SIGN_IN = "sign-in-of-the-suite";

const REPOSITORY_PATH = `/repos/${REPOSITORY.owner}/${REPOSITORY.name}`;
export const REGISTRY_PATH = `/repos/${REPOSITORY.owner}/.jig-hub-authority`;
export const CONTENTS_PATH = `${REGISTRY_PATH}/contents`;
export const RECORD_PATH = `${CONTENTS_PATH}/repos/${REPOSITORY.id}.json`;

const owner = { login: REPOSITORY.owner, type: "Organization" };

/** A file as the forge's contents read answers it. */
export const fileAnswer = (text: string): ForgeAnswer => ({
  status: 200,
  body: {
    type: "file",
    encoding: "base64",
    content: Buffer.from(text).toString("base64"),
  },
});

/** The registry's record of the repository in `mode`. */
export const modeRecord = (mode: "managed" | "unmanaged"): string =>
  `${JSON.stringify({
    schemaVersion: 1,
    mode,
    pinnedInstanceId: mode === "managed" ? "hub-a" : null,
    authorityGeneration: 1,
    updatedAtMs: 1_700_000_000_000,
    priorDigest: null,
  })}\n`;

type Forge = ReturnType<typeof startForge>;

/** Makes the forge show the repository and a registry that declares `mode` for it. */
export function declare(forge: Forge, mode: "managed" | "unmanaged"): void {
  forge.requests.length = 0;
  forge.answers.clear();
  forge.answers.set(REPOSITORY_PATH, {
    status: 200,
    body: { id: REPOSITORY.id, name: REPOSITORY.name, owner },
  });
  forge.answers.set(REGISTRY_PATH, {
    status: 200,
    body: { id: 9, name: ".jig-hub-authority", owner },
  });
  forge.answers.set(CONTENTS_PATH, {
    status: 200,
    body: [{ type: "dir", name: "repos" }],
  });
  forge.answers.set(RECORD_PATH, fileAnswer(modeRecord(mode)));
}

/**
 * A program that runs the suite's agent with `dir` as its place for the plan
 * and the log.
 */
function writeAgent(dir: string): string {
  const program = join(dir, "agent");
  writeFileSync(
    program,
    `#!/bin/sh\nexec '${process.execPath}' --no-env-file --config=/dev/null '${AGENT_PROGRAM}' '${dir}' "$@"\n`,
  );
  chmodSync(program, 0o755);
  return program;
}

let cachedHarness: Uint8Array | undefined;
let cachedAgent: Uint8Array | undefined;

/** The same agent as one program, for an isolation in which neither this repository nor its runtime is there. */
function compileAgent(dir: string): string {
  const program = join(dir, "isolated-agent");
  if (cachedAgent !== undefined) {
    writeFileSync(program, cachedAgent, { mode: 0o755 });
  } else {
    const built = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        AGENT_PROGRAM,
        "--outfile",
        program,
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    if (built.exitCode !== 0)
      throw new ReleaseError(
        `the agent did not compile: ${built.stderr.toString()}`,
      );
    cachedAgent = readFileSync(program);
  }
  // Codex is installed with these beside it, and refused without them.
  for (const name of ["codex-code-mode-host", "codex-exec-server"])
    writeFileSync(join(dir, name), "", { mode: 0o755 });
  return program;
}

const DECOYS =
  "jig bun node sh bash claude codex agy git gh curl npx ssh env".split(" ");

/** Programs that write their name down when they are run. */
function writeDecoys(dir: string): void {
  for (const name of DECOYS) {
    writeFileSync(
      join(dir, name),
      `#!/bin/sh\necho "${name} $*" >> '${join(dir, "ran.log")}'\n`,
    );
    chmodSync(join(dir, name), 0o755);
  }
}

const PLUGIN_PARTS = [
  "plugin/.claude-plugin",
  "plugin/hooks",
  "plugin/runtime",
  "plugin/shared/agent-harness/port.ts",
  "plugin/shared/agent-harness/token-anatomy.ts",
  "plugin/shared/skill-plugin-root.ts",
  "plugin/shared/jig-home.ts",
  "plugin/shared/outcome.ts",
  "plugin/shared/review-lenses/lenses",
  "plugin/shared/shapes.ts",
  "plugin/skills/audit",
  "plugin/skills/do-item",
  "plugin/skills/drive-pr",
  "plugin/skills/followup",
];

/** The parts of this repository's plugin the suite's workflows name, copied out of it. */
function copyPlugin(to: string, parts: readonly string[] = PLUGIN_PARTS): void {
  const files = git(ROOT, ["ls-files", "-z", "--", ...parts])
    .split("\0")
    .filter((path) => isShipped(path) && existsSync(join(ROOT, path)));
  for (const path of files)
    cpSync(join(ROOT, path), join(to, path.slice("plugin/".length)));
}

export interface Suite {
  readonly scratch: string;
  readonly forge: Forge;
  /** The release's directory, its manifest and the key that signed it. */
  readonly release: string;
  readonly manifest: ReleaseManifest;
  readonly key: KeyObject;
  readonly pluginRoot: string;
  readonly claudePluginRoot?: string;
  /** Where the agent's program, plan and log are. */
  readonly agentDir: string;
  readonly agent: string;
  /** The agent's program for managed work, when the suite does any. */
  readonly isolatedAgent: string | undefined;
  readonly model: ReturnType<typeof startModel>;
  readonly checkout: string;
  readonly decoys: string;
  readonly git: string;
  /** Milliseconds spent on the build and on compiling, for the suite's report. */
  readonly buildMs: number;
  stop(): void;
}

/** Builds everything once; `managed` adds what isolated agents need, `withClaudePlugin` gives Claude Code a whole plugin of its own. */
export async function startSuite({
  managed = false,
  withClaudePlugin = false,
  editHarness,
}: {
  managed?: boolean;
  withClaudePlugin?: boolean;
  editHarness?: (bundle: string) => string;
} = {}): Promise<Suite> {
  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-harness-")),
  );
  const at = (name: string): string => {
    const dir = join(scratch, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const pluginRoot = at("plugin");
  copyPlugin(pluginRoot);
  const claudePluginRoot = withClaudePlugin ? at("claude-plugin") : undefined;
  if (claudePluginRoot !== undefined) copyPlugin(claudePluginRoot, ["plugin"]);
  const started = performance.now();
  const { privateKey: key } = generateKeyPairSync("ed25519");
  const release = at("release");
  const manifest = await makeRelease({
    root: ROOT,
    out: release,
    key,
    sequence: 3,
    ...(editHarness && { edit: editHarness }),
    ...(!editHarness && cachedHarness && { prebuilt: cachedHarness }),
    tools: [
      lockedTool("claude-code", claudePluginRoot ?? pluginRoot),
      lockedTool("codex", pluginRoot),
    ],
  });
  if (!editHarness && cachedHarness === undefined)
    cachedHarness = readFileSync(join(release, buildName()));
  const buildMs = performance.now() - started;
  const agentDir = at("agent");
  const agent = writeAgent(agentDir);
  const decoys = at("decoys");
  writeDecoys(decoys);
  const checkout = at("checkout");
  git(checkout, ["init", "-q"]);
  git(checkout, [
    "remote",
    "add",
    "origin",
    `https://${FORGE_HOST}/${REPOSITORY.owner}/${REPOSITORY.name}.git`,
  ]);
  const forge = startForge();
  const model = startModel(scratch);
  writeSignIn(at("codex-sign-in"));
  return {
    isolatedAgent: managed ? compileAgent(agentDir) : undefined,
    model,
    scratch,
    forge,
    release,
    manifest,
    key,
    pluginRoot,
    ...(claudePluginRoot === undefined ? {} : { claudePluginRoot }),
    agentDir,
    agent,
    checkout,
    decoys,
    git: unshimmedGit() ?? "git",
    buildMs,
    stop: () => {
      forge.stop();
      model.stop();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

export interface Ran {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The directory of the suite's own Codex sign-in. */
export const codexHome = (suite: Suite): string =>
  join(suite.scratch, "codex-sign-in");

/** The environment a person's shell would give, with nothing of this process's own. */
export const homeEnv = (
  suite: Suite,
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> => ({
  HOME: home,
  PATH: suite.decoys,
  // What a harness that is killed by force leaves behind goes with the suite.
  TMPDIR: suite.scratch,
  ...(suite.isolatedAgent === undefined
    ? {}
    : {
        ANTHROPIC_BASE_URL: suite.model.url,
        NODE_EXTRA_CA_CERTS: suite.model.certFile,
        CLAUDE_CODE_OAUTH_TOKEN: SIGN_IN,
        CODEX_HOME: codexHome(suite),
        JIG_CODEX_URL: suite.model.codexUrl,
      }),
  ...extra,
});

/** Runs a program to its end. */
export async function runProgram(
  program: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; input?: string },
): Promise<Ran> {
  const child = Bun.spawn([program, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdin: new Blob([options.input ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const read = (stream: ReadableStream<Uint8Array>): Promise<string> =>
    new Response(stream).text();
  const printed = Promise.all([read(child.stdout), read(child.stderr)]);
  const exitCode = await child.exited;
  const [stdout, stderr] = await printed;
  return { exitCode, stdout, stderr };
}

/** A release that shares the suite's program and differs in its manifest or signer. */
export function releaseWith(
  suite: Suite,
  name: string,
  edit: (manifest: ReleaseManifest) => ReleaseManifest,
  key: KeyObject = suite.key,
): string {
  const dir = join(suite.scratch, "releases", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  linkSync(join(suite.release, buildName()), join(dir, buildName()));
  writeFileSync(
    join(dir, "manifest.json"),
    signedManifest(edit(structuredClone(suite.manifest)), key),
  );
  writeFileSync(
    join(dir, "release.pub"),
    readFileSync(join(suite.release, "release.pub")),
  );
  return dir;
}

/** What is installed beside the harness: the tools the suite's agent stands for, and the forge. */
export interface InstalledWith {
  readonly tools?: readonly ToolId[];
  readonly forge?: string;
  /** Further arguments of the install, as written. */
  readonly extra?: readonly string[];
}

/** The arguments that install `release` with the suite's agent as each tool. */
export const installArgs = (
  suite: Suite,
  release: string,
  {
    tools = ["claude-code"],
    forge = `${FORGE_HOST}=${suite.forge.apiBase}`,
    extra = [],
  }: InstalledWith = {},
): string[] => [
  "install",
  "--release",
  release,
  "--trust-key",
  join(release, "release.pub"),
  "--git",
  suite.git,
  ...tools.flatMap((id) => [
    "--tool",
    `${id}=${suite.pluginRoot},${suite.isolatedAgent ?? suite.agent}`,
  ]),
  "--forge",
  forge,
  ...extra,
];

/** A clean home, and what is installed in it. */
export interface Home {
  readonly home: string;
  readonly recordFile: string;
  readonly record: () => InstallationRecord;
}

export function newHome(suite: Suite, name: string): Home {
  const home = join(suite.scratch, "homes", name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const recordFile = join(home, ".jig", "harness", "installation.json");
  return {
    home,
    recordFile,
    record: () => JSON.parse(readFileSync(recordFile, "utf8")),
  };
}

/** Installs a release into a new clean home with the release's own program. */
export async function installInto(
  suite: Suite,
  name: string,
  release: string = suite.release,
  installedWith: InstalledWith = {},
): Promise<Home & { readonly ran: Ran }> {
  const home = newHome(suite, name);
  const ran = await runProgram(
    join(release, buildName()),
    installArgs(suite, release, installedWith),
    { cwd: suite.checkout, env: homeEnv(suite, home.home) },
  );
  return { ...home, ran };
}
