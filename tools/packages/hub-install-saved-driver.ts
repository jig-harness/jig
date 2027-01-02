// Scope: the installer's questions and root steps as one program, for the tests
// of its second run. Every directory lies below the test's and every account is
// this one. The Hub's commands are the built program's own. GitHub is the
// test's server; sudo, Tailscale, git, gh and the harness are stand-ins here.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { cli } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { REFRESH_COMMAND } from "../../packages/harness/src/install-args.ts";
import { parseRecord, recordText } from "../../packages/harness/src/record.ts";
import { TOOL_IDS } from "../../packages/harness/src/tools.ts";
import {
  defaultHarness,
  harnesses,
} from "../../plugin/shared/agent-harness/index.ts";
import type { Ran, Runner, RunOptions } from "../hub-install/commands.ts";
import type { HubInstallLayout } from "../hub-install/layout.ts";
import type { MainOptions } from "../hub-install/run.ts";

export interface DriverInput {
  readonly layout: HubInstallLayout;
  readonly installed: string;
  readonly values: MainOptions;
  readonly login: string;
  /** Where the test answers for GitHub. */
  readonly github: string;
  readonly bin: string;
  /** What starts the built programs in the last step, where it is not Bun. */
  readonly bun?: string;
  /** Every command with its surroundings, one line each. */
  readonly calls: string;
  /** Kill this program at its n-th change of a file in the agents' setup. */
  readonly killAt?: number;
  /** Write down each such change here. */
  readonly steps?: string;
  /** Another owner that the agents' files should have. */
  readonly agentsUid?: number;
}

const isInput = (value: unknown): value is DriverInput =>
  isRecord(value) && isRecord(value.layout) && isRecord(value.values);
const given: unknown = JSON.parse(process.argv[2] ?? "");
assert(isInput(given));
const input = given;
const { layout, installed, bin } = input;
const { appendFileSync } = fs;

let isInSetup = false;
let changes = 0;
type Call = (...args: unknown[]) => unknown;
const files = fs as unknown as Record<string, Call>;
for (const name of ["openSync", "writeFileSync", "renameSync"]) {
  const real = files[name] as Call;
  files[name] = (...args) => {
    const isRead = name === "openSync" && args[1] !== "wx";
    if (isInSetup && !isRead) {
      changes += 1;
      if (input.steps) appendFileSync(input.steps, `${name}\n`);
      if (changes === input.killAt) process.kill(process.pid, "SIGKILL");
    }
    return real(...args);
  };
}
syncBuiltinESMExports();

const send = globalThis.fetch;
globalThis.fetch = Object.assign(
  (address: string | URL | Request, init?: BunFetchRequestInit) => {
    // The Hub of this machine, which answers for itself.
    if (init?.unix !== undefined) return send(address, init);
    const url = new URL(address instanceof Request ? address.url : address);
    assert.equal(url.origin, "https://api.github.com");
    return send(new URL(url.pathname + url.search, input.github), init);
  },
  { preconnect: send.preconnect },
);

// Loaded only now, so that they get the functions above.
const { runCommand } = await import("../hub-install/commands.ts");
const { setupAgents } = await import("../hub-install/agents.ts");
const { finishSetup } = await import("../hub-install/finish.ts");
const { pathsOf } = await import("../hub-install/layout.ts");
const { readTailscale } = await import("../hub-install/machine.ts");
const { runAgentsPhase } = await import("../hub-install/run.ts");
const { lookAtSaved } = await import("../hub-install/saved.ts");
const { digestOf } = await import("../../packages/harness/src/digest.ts");

const paths = pathsOf(layout);
const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
const accounts = {
  hub: { name: "jig-hub", uid, gid, home: layout.hubHome },
  agents: {
    name: "jig-agents",
    uid: input.agentsUid ?? uid,
    gid,
    home: layout.agentsHome,
  },
};
const done: Ran = { exitCode: 0, stdout: "", stderr: "" };

/** `jig install`: the release copied, and the record of it, which has the
 * dependency directories of this command and no other. */
function installHarness(command: readonly string[]): Ran {
  const option = (name: string) => command[command.indexOf(name) + 1] ?? "";
  const release = option("--release");
  const program = command[0] ?? "";
  const target = join(dirname(paths.harnessInstallation), "a");
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(program, join(target, "jig"));
  fs.copyFileSync(
    join(release, "manifest.json"),
    join(target, "manifest.json"),
  );
  const [, named, pluginRoot, tool] =
    /^([^=]+)=([^,]+),(.+)$/.exec(option("--tool")) ?? [];
  const id = TOOL_IDS.find((one) => one === named);
  assert(id === defaultHarness().runtime && pluginRoot && tool);
  const digest = (path: string) => digestOf(fs.readFileSync(path));
  const key = fs
    .readFileSync(option("--trust-key"), "utf8")
    .replace(/-----[A-Z ]+-----|\s/g, "");
  const record = recordText({
    schema: "jig-harness-installation/v1",
    sequence: 1,
    harness: {
      path: join(target, "jig"),
      digest: digest(program),
      version: "1",
    },
    manifest: {
      path: join(target, "manifest.json"),
      digest: digest(join(release, "manifest.json")),
    },
    trustedKey: key,
    tools: [{ id, pluginRoot, program: tool, programDigest: digest(tool) }],
    programs: { git: option("--git"), gh: option("--gh") },
    forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
  });
  Bun.spawnSync(["cp", "/dev/stdin", paths.harnessInstallation], {
    stdin: new TextEncoder().encode(record),
  });
  return done;
}

/** The harness's own check: it refuses what was changed after the install. */
function checkHarness(): Ran {
  const record = parseRecord(
    fs.readFileSync(paths.harnessInstallation, "utf8"),
  );
  assert(record.ok);
  const { harness, manifest, tools } = record.value;
  const isSame = [
    harness,
    manifest,
    ...tools.map(({ program, programDigest }) => ({
      path: program,
      digest: programDigest,
    })),
  ].every(({ path, digest }) => digestOf(fs.readFileSync(path)) === digest);
  return isSame ? { ...done, stdout: "[]\n" } : { ...done, exitCode: 1 };
}

function gitOrGh(command: readonly string[], how: RunOptions): Ran {
  if (command.includes("get-url"))
    return { ...done, stdout: "https://github.com/example-owner/sample.git\n" };
  if (command.includes("clone"))
    fs.mkdirSync(join(command.at(-1) ?? "", ".git"), { recursive: true });
  if (command.includes("login"))
    Bun.spawnSync(
      ["sh", "-c", 'umask 077; cat > "$XDG_CONFIG_HOME/gh/hosts.yml"'],
      {
        env: { ...process.env, ...how.env },
        stdin: new TextEncoder().encode(how.input),
      },
    );
  return done;
}

const runner: Runner = (command, how = {}) => {
  const [program = ""] = command;
  const { input: piped, ...shown } = how;
  appendFileSync(
    input.calls,
    `${JSON.stringify({ command, ...shown, hasInput: piped !== undefined })}\n`,
  );
  if (program === "tailscale")
    return {
      ...done,
      stdout: JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "machine.example.ts.net.", UserID: 7 },
        User: { "7": { LoginName: input.login } },
      }),
    };
  if (program.startsWith(join(installed, "harness")))
    return command[1] === REFRESH_COMMAND
      ? checkHarness()
      : installHarness(command);
  if (dirname(program) === bin) return gitOrGh(command, how);
  if (program === "systemctl")
    return { ...done, exitCode: 1, stderr: "the Hub needs no restart here" };
  return runCommand(command, how);
};

const option = (args: readonly string[], name: string) =>
  args.find((one) => one.startsWith(`--${name}=`))?.slice(name.length + 3);

cli(async () => {
  await runAgentsPhase(
    installed,
    input.values,
    {
      agents: harnesses().map(({ name }) => name),
      tailscale: readTailscale(runner),
    },
    {
      layout,
      look: async (at, repository) => {
        const report = await lookAtSaved({
          installed: at,
          repository,
          layout,
          paths,
          accounts,
          runner,
          bun: process.execPath,
          timeoutMs: 1_000,
        });
        // As it comes through sudo.
        return JSON.parse(JSON.stringify(report));
      },
      run: async (script, args) => {
        if (script === "finish-privileged.ts") {
          await finishSetup({
            installed,
            repository: option(args, "repository") ?? "",
            dashboardLogin: option(args, "dashboard-login"),
            layout,
            accounts,
            join: option(args, "join"),
            bun: input.bun ?? process.execPath,
            runner,
          });
          return;
        }
        isInSetup = true;
        await setupAgents({
          jobPath: args[1] ?? "",
          layout,
          accounts,
          runner,
          agentProgram: join(bin, defaultHarness().program),
          gitPath: join(bin, "git"),
          ghPath: join(bin, "gh"),
          waitMs: 1_000,
        });
        isInSetup = false;
      },
    },
  );
  console.log("the run is over");
  return 0;
});
