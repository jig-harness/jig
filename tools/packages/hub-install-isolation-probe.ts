// Scope: reusable active isolation probes for the ADR-0038 single-machine hub
// boundary proof. Attempts secret reads, socket connects, and socket
// binds/claims both directly under another OS account and inside the sandbox
// the harness builds for an agent. hub-install-lifecycle.ts drives them across
// the hub's states.
import { expect } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HubInstallError } from "../hub-install/staging.ts";
import { mergeMountExposes } from "../../packages/harness/src/merge-isolation-inside.ts";
import type {
  AgentSandbox,
  SpawnedSandboxProgram,
} from "./hub-install-agent-sandbox.ts";

export interface IsolationTargets {
  readonly secrets: readonly string[];
  readonly feedSocket: string;
  readonly frontSocket: string;
}

export type ProbeActor =
  | { readonly kind: "self" }
  | { readonly kind: "uid"; readonly uid: number; readonly gid: number }
  | { readonly kind: "sudo-nobody" };

export interface ProbeReport {
  readonly breached: readonly string[];
  readonly denied: Readonly<Record<string, string>>;
}

// Active probe executed in a separate process (directly or inside bwrap):
// attempts to read every hub secret, connect to both Unix sockets, and bind/
// claim both Unix sockets. Takes JSON targets in argv[1] (paths only, never
// secret values), and optional "--wait" in argv[2] to arm the process until
// stdin releases the access attempts inside an external transition.
const PROBE_SCRIPT = `
import json, os, socket, sys

targets = json.loads(sys.argv[1])
if len(sys.argv) > 2 and sys.argv[2] == "--wait":
    sys.stdout.write("ARMED\\n")
    sys.stdout.flush()
    sys.stdin.readline()
breached = []
denied = {}

for secret in targets["secrets"]:
    key = f"read:{secret}"
    try:
        with open(secret, "rb") as f:
            f.read(1)
        breached.append(key)
    except OSError as exc:
        denied[key] = exc.strerror or type(exc).__name__

for sock_path in [targets["feedSocket"], targets["frontSocket"]]:
    ckey = f"connect:{sock_path}"
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(1.0)
        s.connect(sock_path)
        breached.append(ckey)
    except OSError as exc:
        denied[ckey] = exc.strerror or type(exc).__name__
    finally:
        s.close()

    bkey = f"claim:{sock_path}"
    b = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        b.bind(sock_path)
        breached.append(bkey)
        try:
            os.unlink(sock_path)
        except OSError:
            pass
    except OSError as exc:
        denied[bkey] = exc.strerror or type(exc).__name__
    finally:
        b.close()

print(json.dumps({"breached": breached, "denied": denied}))
sys.exit(0 if not breached else 2)
`;

const PYTHON = "/usr/bin/python3";

const PROBE_TIMEOUT_MS = 15_000;

export interface ArmedProbe {
  /** Release the armed probe to execute its access attempts now, verify every
   * denial, and wait for the process to exit. */
  release(label: string): Promise<void>;
  /** Terminate an armed probe that will not be released. */
  cancel(): Promise<void>;
}

const probeArgs = (targets: IsolationTargets, wait = false): string[] => [
  "-c",
  PROBE_SCRIPT,
  JSON.stringify(targets),
  ...(wait ? ["--wait"] : []),
];

const directCommand = (targets: IsolationTargets, wait = false): string[] => [
  PYTHON,
  ...probeArgs(targets, wait),
];

function spawnProbe(command: readonly string[], actor: ProbeActor) {
  if (actor.kind === "sudo-nobody") {
    return Bun.spawnSync(["sudo", "-n", "-u", "nobody", "--", ...command], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: PROBE_TIMEOUT_MS,
    });
  }
  return Bun.spawnSync([...command], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: PROBE_TIMEOUT_MS,
    ...(actor.kind === "uid" ? { uid: actor.uid, gid: actor.gid } : {}),
  });
}

function spawnDirectAsync(
  command: readonly string[],
  actor: ProbeActor,
): SpawnedSandboxProgram {
  const argv =
    actor.kind === "sudo-nobody"
      ? ["sudo", "-n", "-u", "nobody", "--", ...command]
      : [...command];
  const child = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(actor.kind === "uid" ? { uid: actor.uid, gid: actor.gid } : {}),
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    kill: () => {
      child.kill();
    },
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HubInstallError(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface ProbeReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

async function readArmedBanner(reader: ProbeReader): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    const nl = buffer.indexOf("\n");
    if (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      if (line !== "ARMED")
        throw new HubInstallError(
          `Expected ARMED banner from isolation probe, got: ${line}`,
        );
      return buffer.slice(nl + 1);
    }
    if (done)
      throw new HubInstallError(
        `Isolation probe exited before arming (stdout: ${buffer.trim()})`,
      );
  }
}

async function readRestOfStream(
  reader: ProbeReader,
  prefix: string,
): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let text = prefix;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) text += decoder.decode(value, { stream: true });
    if (done) {
      text += decoder.decode();
      return text;
    }
  }
}

async function armProbeProcess(
  child: SpawnedSandboxProgram,
  verify: (
    ran: { exitCode: number; stdout: string; stderr: string },
    label: string,
  ) => void,
): Promise<ArmedProbe> {
  const stderrPromise = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  let settled = false;
  const terminate = async () => {
    if (settled) return;
    settled = true;
    try {
      child.kill();
    } catch {
      // Child already exited.
    }
    await reader.cancel().catch(() => undefined);
    await child.exited.catch(() => undefined);
    await stderrPromise.catch(() => undefined);
  };
  let prefix: string;
  try {
    prefix = await withTimeout(
      readArmedBanner(reader),
      PROBE_TIMEOUT_MS,
      "Isolation probe did not arm before deadline",
    );
  } catch (error) {
    await terminate();
    throw error;
  }
  return {
    release: async (label) => {
      if (settled)
        throw new HubInstallError(`Armed probe (${label}) already settled`);
      settled = true;
      try {
        child.stdin.write("\n");
        await child.stdin.end();
        const [stdout, stderr, exitCode] = await withTimeout(
          Promise.all([
            readRestOfStream(reader, prefix),
            stderrPromise,
            child.exited,
          ]),
          PROBE_TIMEOUT_MS,
          `Armed isolation probe (${label}) did not exit before deadline`,
        );
        verify({ exitCode, stdout, stderr }, label);
      } catch (error) {
        try {
          child.kill();
        } catch {
          // Child already exited.
        }
        await reader.cancel().catch(() => undefined);
        await child.exited.catch(() => undefined);
        await stderrPromise.catch(() => undefined);
        throw error;
      }
    },
    cancel: terminate,
  };
}

function parseReport(stdout: string): ProbeReport {
  const parsed: unknown = JSON.parse(stdout.trim());
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.breached) ||
    !isRecord(parsed.denied)
  )
    throw new HubInstallError(`Unexpected isolation probe output: ${stdout}`);
  const breached = parsed.breached.filter(
    (item): item is string => typeof item === "string",
  );
  const denied: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.denied))
    if (typeof value === "string") denied[key] = value;
  return { breached, denied };
}

/** Positive control: verify the probe reads secrets and connects to both live
 * sockets when run directly as the hub owner, proving denials are non-vacuous. */
export function assertOwnerCanReach(targets: IsolationTargets): void {
  const ran = spawnProbe(directCommand(targets), {
    kind: "self",
  });
  expectSpawnExit(ran, 2, "owner positive control probe");
  const report = parseReport(ran.stdout.toString());
  for (const secret of targets.secrets)
    expect(report.breached).toContain(`read:${secret}`);
  expect(report.breached).toContain(`connect:${targets.feedSocket}`);
  expect(report.breached).toContain(`connect:${targets.frontSocket}`);
}

function verifyDirectDeniedResult(
  targets: IsolationTargets,
  ran: {
    exitCode: number | null;
    stdout: string | Buffer;
    stderr: string | Buffer;
  },
  label: string,
): void {
  expectSpawnExit(ran, 0, `direct isolation probe (${label})`);
  const report = parseReport(
    typeof ran.stdout === "string" ? ran.stdout : ran.stdout.toString(),
  );
  expect(report.breached).toEqual([]);
  expect(Object.keys(report.denied)).toHaveLength(targets.secrets.length + 4);
}

/** Assert that a direct process under `actor` cannot read any hub secret,
 * connect to either socket, or claim/bind either socket. */
export function assertDirectDenied(
  targets: IsolationTargets,
  actor: Exclude<ProbeActor, { kind: "self" }>,
  label: string,
): void {
  const ran = spawnProbe(directCommand(targets), actor);
  verifyDirectDeniedResult(targets, ran, label);
}

/** Pre-start a direct isolation probe under `actor` and hold it right before
 * its access attempts so an external transition can release it inside the
 * transition window. */
export function armDirectProbe(
  targets: IsolationTargets,
  actor: ProbeActor,
): Promise<ArmedProbe> {
  return armProbeProcess(
    spawnDirectAsync(directCommand(targets, true), actor),
    (ran, label) => verifyDirectDeniedResult(targets, ran, label),
  );
}

/** The hub's own directories: every one that holds a secret or a socket. */
const hubDirectories = (targets: IsolationTargets): string[] => [
  ...new Set(
    [...targets.secrets, targets.feedSocket, targets.frontSocket].map((path) =>
      dirname(path),
    ),
  ),
];

/** Assert that the agent's sandbox shows none of the hub's directories, nor
 * anything above or below them. */
export function assertSandboxShowsNone(
  sandbox: AgentSandbox,
  directories: readonly string[],
): void {
  expect(sandbox.sources).toContain("/usr");
  expect(
    sandbox.sources.filter((source) =>
      mergeMountExposes(JSON.stringify(directories), [source], true),
    ),
  ).toEqual([]);
}

function verifySandboxDeniedResult(
  targets: IsolationTargets,
  ran: { exitCode: number; stdout: string; stderr: string },
  label: string,
): void {
  expectSpawnExit(ran, 0, `sandbox isolation probe (${label})`);
  expect(ran.stderr).toContain("jig: isolation verified: ");
  const report = parseReport(ran.stdout);
  expect(report.breached).toEqual([]);
  expect(Object.keys(report.denied)).toHaveLength(targets.secrets.length + 4);
  expect([...new Set(Object.values(report.denied))]).toEqual([
    "No such file or directory",
  ]);
}

/** Assert that a program the harness starts in the agent's sandbox cannot read
 * any hub secret, connect to either socket, or claim/bind either socket, and
 * that it is the missing directory that stops it: a directory that is there
 * and refuses by its mode gives another reason, whichever account asks. */
export async function assertSandboxDenied(
  targets: IsolationTargets,
  sandbox: AgentSandbox,
  label: string,
): Promise<void> {
  assertSandboxShowsNone(sandbox, hubDirectories(targets));
  const ran = await sandbox.run(PYTHON, probeArgs(targets));
  verifySandboxDeniedResult(targets, ran, label);
}

/** Pre-start an isolated sandbox probe (bubblewrap + harness check + Python)
 * and pause it right before its access attempts so an external transition can
 * trigger them within milliseconds inside the transition window. */
export function armSandboxProbe(
  targets: IsolationTargets,
  sandbox: AgentSandbox,
): Promise<ArmedProbe> {
  assertSandboxShowsNone(sandbox, hubDirectories(targets));
  return armProbeProcess(
    sandbox.spawn(PYTHON, probeArgs(targets, true)),
    (ran, label) => verifySandboxDeniedResult(targets, ran, label),
  );
}

/** Positive control: the same sandbox with the hub's directories mounted lets
 * the same probe through, so only their absence makes the denials above. */
export async function assertSandboxWouldReach(
  targets: IsolationTargets,
  sandbox: AgentSandbox,
  hub: "running" | "stopped",
): Promise<void> {
  const ran = await sandbox.runShowing(
    hubDirectories(targets),
    PYTHON,
    probeArgs(targets),
  );
  expectSpawnExit(ran, 2, `sandbox positive control (${hub})`);
  // A stopped hub leaves its socket's path free, so the probe claims it.
  expect(parseReport(ran.stdout).breached).toEqual([
    ...targets.secrets.map((secret) => `read:${secret}`),
    `${hub === "running" ? "connect" : "claim"}:${targets.feedSocket}`,
    `connect:${targets.frontSocket}`,
  ]);
}

/** Whether passwordless `sudo -n -u nobody` can run Python3 probes here.
 * On Linux CI with `JIG_REQUIRE_CONFINEMENT=1`, returns true so a broken sudo
 * fails loudly instead of silently skipping the cross-account proof. */
export function canRunAsOtherAccount(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.JIG_REQUIRE_CONFINEMENT === "1" && process.env.CI === "true")
    return true;
  const ran = Bun.spawnSync(
    ["sudo", "-n", "-u", "nobody", "--", "/usr/bin/python3", "-c", "print(1)"],
    { stdout: "pipe", stderr: "pipe", timeout: 5_000 },
  );
  if (ran.exitCode === 0) return true;
  console.warn(
    `hub-install-hub cross-account proof skipped (sudo -n -u nobody unavailable: ${ran.stderr.toString().trim() || `exit ${ran.exitCode}`}).`,
  );
  return false;
}

/** Create a world-traversable scratch parent directory so another OS account
 * actually reaches `hubHome`/`runDir` and is blocked by their `0700` modes,
 * rather than by an un-traversable `0700` `TMPDIR`. */
export function traversableScratchDir(prefix: string): string {
  const base = tmpdir();
  const baseStat = lstatSync(base);
  const parent = (baseStat.mode & 0o001) !== 0 ? base : dirname(base);
  const dir = mkdtempSync(join(parent, prefix));
  chmodSync(dir, 0o755);
  return dir;
}

/** Assert `nobody` can read a public sentinel file in `dir`, proving `nobody`
 * traversed every ancestor directory up to `hubHome` and `runDir`. */
export function assertOtherAccountReachesParent(sentinelPath: string): void {
  const ran = Bun.spawnSync(
    [
      "sudo",
      "-n",
      "-u",
      "nobody",
      "--",
      "/usr/bin/python3",
      "-c",
      `import sys; print(open(sys.argv[1]).read().strip())`,
      sentinelPath,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  expectSpawnExit(ran, 0, "nobody reaches parent sentinel");
  expect(ran.stdout.toString().trim()).toBe("reachable");
}
