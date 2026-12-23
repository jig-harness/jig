/**
 * The registry of agent harnesses
 * ([ADR-0026](../../../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)):
 * Claude Code, Codex and OpenCode, in that order, which is the order every
 * caller that asks each harness in turn (the quota adapters, the environment's
 * removals) reads them in. A harness is added by writing an implementation of
 * `port.ts` and listing it here; `registerHarness` adds one for the life of
 * the process, which is how a test runs a harness Jig does not ship.
 *
 * Antigravity supplies running-session discovery here. Its Hub launch route
 * runs through the standalone harness and host dispatcher admission path.
 *
 * Callers find a harness by what they hold: an account's or a launch
 * record's vendor (`harnessNamed`), the program a pass command starts
 * (`harnessOfProgram`) or the runtime a session detects (`harnessOfRuntime`).
 */
import { basename } from "node:path";
import { Defect } from "../outcome.ts";
import { antigravitySessionReader } from "./antigravity-session.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { opencode } from "./opencode.ts";
import type {
  AgentHarness,
  HarnessName,
  HostEnvironment,
  RunningSession,
  RunningSessionReader,
} from "./port.ts";

export type {
  AccountIdentity,
  AgentHarness,
  HarnessName,
  HostEnvironment,
  PassRequest,
  PermissionRequestScanner,
} from "./port.ts";

const registered: AgentHarness[] = [claudeCode, codex, opencode];

/** Every registered harness, built-in ones first. */
export function harnesses(): readonly AgentHarness[] {
  return registered;
}

/** How long discovery may take across every reader before it reports nothing. */
export const RUNNING_SESSION_DEADLINE_MS = 3_000;

/** A reader's answer by `ms`; a reader that throws, rejects or is late counts as not detected. */
async function readBy(
  read: () => ReturnType<RunningSessionReader>,
  ms: number,
): Promise<{ session: string | null } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(read)
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The harness and session that started this command, when identifiable.
 * Every reader shares one deadline, so discovery always settles.
 */
export async function runningSession(
  env: HostEnvironment = process.env,
  deadlineMs = RUNNING_SESSION_DEADLINE_MS,
): Promise<RunningSession | null> {
  const until = performance.now() + deadlineMs;
  for (const harness of [...registered, antigravitySessionReader]) {
    const reader = harness.runningSession;
    if (reader === undefined) continue;
    const left = until - performance.now();
    if (left <= 0) return null;
    const observed = await readBy(() => reader(env), left);
    if (observed != null)
      return { harness: harness.name, session: observed.session };
  }
  return null;
}

/** The harness a caller with no session to read falls back to: the first registered, Claude Code. */
export function defaultHarness(): AgentHarness {
  return registered[0] as AgentHarness;
}

/**
 * Add `harness` to the registry until the returned function removes it. A
 * name already registered is a defect: two implementations of one name
 * would make every lookup a guess.
 */
export function registerHarness(harness: AgentHarness): () => void {
  if (registered.some((h) => h.name === harness.name))
    throw new Defect(`a harness named ${harness.name} is already registered`);
  registered.push(harness);
  return () => {
    const at = registered.indexOf(harness);
    if (at !== -1) registered.splice(at, 1);
  };
}

/** The harness `name` names; `null` when none is registered under it. */
export function harnessNamed(
  name: string | null | undefined,
): AgentHarness | null {
  if (name === null || name === undefined) return null;
  return registered.find((h) => h.name === name) ?? null;
}

/** Whether `name` names a registered harness. */
export function isHarnessName(name: unknown): name is HarnessName {
  return typeof name === "string" && harnessNamed(name) !== null;
}

/**
 * The harness `name` names, for a caller that holds a name validated
 * earlier (a launch record read through its guard, an admitted account):
 * an unregistered one there is a defect.
 */
export function harnessFor(name: HarnessName): AgentHarness {
  const harness = harnessNamed(name);
  if (harness === null)
    throw new Defect(`no agent harness is registered under ${name}`);
  return harness;
}

/** A trailing platform binary extension, so `claude.exe` and `codex.cmd` read as their Unix names. */
const BINARY_EXT_RE = /\.(exe|cmd|bat|ps1)$/i;

/** The harness whose program `argv0` starts, by its base name; `null` for any other program. */
export function harnessOfProgram(
  argv0: string | undefined,
): AgentHarness | null {
  if (argv0 === undefined || argv0 === "") return null;
  const name = basename(argv0).replace(BINARY_EXT_RE, "");
  return registered.find((h) => h.program === name) ?? null;
}

/** The harness of a detected session runtime (`claude-code`, `codex`); `null` for any other. */
export function harnessOfRuntime(
  runtime: string | null | undefined,
): AgentHarness | null {
  if (runtime === null || runtime === undefined) return null;
  return registered.find((h) => h.runtime === runtime) ?? null;
}

/** Every registered harness's configuration-directory variable. */
export function directoryVariables(): string[] {
  return registered.map((h) => h.environment.directoryVariable);
}

/** Every registered harness's credential variables. */
export function credentialVariables(): string[] {
  return registered.flatMap((h) => h.environment.credentialVariables);
}

/** Whether `name` is a variable some registered harness marks its own sessions with. */
export function isSessionMarker(name: string): boolean {
  return registered.some((h) => h.environment.isSessionMarker(name));
}

/**
 * The variables a launch of `harness` on `configDir` sets, after removing
 * what it removes from `env`: its directory and, for a harness that keeps
 * its state in the XDG base directories, those beneath `configDir` for the stage.
 */
export function withAccountDirectory(
  env: Record<string, string>,
  harness: AgentHarness,
  configDir: string,
  host: HostEnvironment,
  phase: "bootstrap" | "stage" = "stage",
): Record<string, string> {
  const unset = new Set(
    harness.environment.launchUnset.map((name) => name.toUpperCase()),
  );
  for (const name of Object.keys(env))
    if (unset.has(name.toUpperCase())) delete env[name];
  Object.assign(
    env,
    harness.environment.accountVariables(configDir, host, phase),
  );
  return env;
}

/** The programs of the registered harnesses, as a person reads the list (`claude/codex`). */
export function programList(): string {
  return registered.map((h) => h.program).join("/");
}
