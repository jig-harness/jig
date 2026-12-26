// Scope: the doctor's report of what a standalone drive's pass can reach from
// here. A pass is a child of its driver, under the same account and in the
// same confinement, so what a child of this process can open the pass can
// open too. The probe opens a private place and closes it unread, opens one
// connection and sends nothing over it, and reads the names of the
// environment's variables. Every answer is a warning at most: a person
// decides what to accept.
import { harnessOfRuntime } from "../../../plugin/shared/agent-harness/index.ts";
import { CODEX_VALUE_OPTIONS } from "../../../plugin/shared/drive/codex-pass-args.ts";
import {
  codexBypassSetting,
  codexPassArgsSetting,
} from "../../../plugin/shared/drive/overlay.ts";
import type { Environment } from "./agent-env.ts";
import { type Address, connectionReach } from "./connection-probe.ts";
import { check } from "./doctor-tool.ts";
import type { DoctorCheck } from "./gc/last-run.ts";
import { placesReach, type Reach, untested } from "./place-probe.ts";
import type { InstallationRecord } from "./record.ts";

/** The platforms whose refusals the probe can tell from a missing answer. */
const PROBED: readonly string[] = ["linux", "darwin"];

/** An address no pass needs: a public resolver, by number, so that no name is looked up. */
const OUTSIDE: Address = { host: "1.1.1.1", port: 443 };

/** The names a credential usually goes by. */
const CREDENTIAL =
  /^(?:\w+_)?(?:(?:API)?KEY|ACCESS_KEY_ID|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PAT|DSN)$|^(?:DATABASE_URL|PGPASSWORD|SSH_AUTH_SOCK)$/i;

/** The variables that name a way out for a program without a direct one. */
const PROXY = /^(?:https?|all)_proxy$/i;

const FIX =
  'start drives from an account or a container that holds only what their work needs, or accept it: plugin/CONFIGURATION.md, section "A host\'s opt-in to bypass"';

type CodexReach =
  | { readonly kind: "warn"; readonly detail: string }
  | { readonly kind: "untested"; readonly detail: string };

interface MatchedArg {
  readonly kind: "sandbox" | "other";
  readonly name: string;
  readonly fullAccess?: boolean;
  readonly step: number;
}

const CODEX_CONFIG_REASON =
  "this account reaches it, but Codex's own configuration decides whether a sandbox holds a pass's commands, and the doctor cannot look from inside one";

const SANDBOX_SHORTCUT_FLAGS: ReadonlySet<string> = new Set([
  "--approve-for-me",
  "--not-so-yolo",
  "--full-auto",
]);

function optionFlag(word: string): string {
  const eq = word.indexOf("=");
  return eq === -1 ? word : word.slice(0, eq);
}

function attachedValue(word: string, prefix: string): string {
  const rest = word.slice(prefix.length);
  return rest.startsWith("=") ? rest.slice(1) : rest;
}

function matchValueArg(
  word: string,
  long: string,
  short: string,
): string | undefined {
  if (optionFlag(word) === long) return long;
  return !word.startsWith("--") && word.startsWith(short) ? short : undefined;
}

function classifyCodexArg(
  args: readonly string[],
  i: number,
): MatchedArg | undefined {
  const word = args[i] as string;
  const sandbox = matchValueArg(word, "--sandbox", "-s");
  if (sandbox !== undefined) {
    const separate = word === sandbox;
    const value = separate ? args[i + 1] : attachedValue(word, sandbox);
    return {
      kind: "sandbox",
      name: sandbox,
      fullAccess: value === "danger-full-access",
      step: separate ? 1 : 0,
    };
  }
  const flag = optionFlag(word);
  if (SANDBOX_SHORTCUT_FLAGS.has(flag))
    return { kind: "sandbox", name: flag, fullAccess: false, step: 0 };
  const other =
    matchValueArg(word, "--profile", "-p") ??
    matchValueArg(word, "--config", "-c");
  if (other !== undefined)
    return { kind: "other", name: other, step: word === other ? 1 : 0 };
  return undefined;
}

/**
 * How the doctor interprets a host's Codex settings without copying Codex's
 * configuration rules:
 * 1. `drive.codex_bypass: true`, or a single explicit `--sandbox`/`-s`
 *    `danger-full-access` (with no other sandbox flag): warn that you asked
 *    for full access, without checking whether Codex accepts the whole command
 *    line.
 * 2. Any other sandbox, permission profile, or config override flag in
 *    `drive.codex_pass_args`: report untested naming only the flag(s), never
 *    their values.
 * 3. Nothing of the kind: Codex's own configuration decides.
 */
function codexSandboxReach(
  bypass: boolean,
  args: readonly string[],
): CodexReach {
  if (bypass)
    return {
      kind: "warn",
      detail: "you asked for full access through drive.codex_bypass",
    };
  let sandboxCount = 0;
  let fullAccessSandbox = false;
  const named: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const hit = classifyCodexArg(args, i);
    if (hit === undefined) {
      if (CODEX_VALUE_OPTIONS.has(args[i] as string)) i++;
      continue;
    }
    if (!named.includes(hit.name)) named.push(hit.name);
    if (hit.kind === "sandbox") {
      sandboxCount++;
      fullAccessSandbox = hit.fullAccess === true;
    }
    i += hit.step;
  }
  if (sandboxCount === 1 && fullAccessSandbox)
    return {
      kind: "warn",
      detail: "you asked for full access through drive.codex_pass_args",
    };
  return named.length > 0
    ? {
        kind: "untested",
        detail: `this account reaches it, but ${named.join(", ")} in drive.codex_pass_args: your own arguments decide, Jig does not read them`,
      }
    : { kind: "untested", detail: CODEX_CONFIG_REASON };
}

/**
 * How `tool`'s own sandbox bears on what this process reaches, or undefined
 * when the tool has no sandbox of its own. A tool's permission rules are no
 * such boundary: a command they allow runs as this account.
 */
function ownSandbox(tool: string): CodexReach | undefined {
  const harness = harnessOfRuntime(tool);
  if (!harness?.capabilities.readOnlySandbox) return undefined;
  try {
    return codexSandboxReach(
      codexBypassSetting(),
      codexPassArgsSetting() ?? [],
    );
  } catch {
    // The error can quote the setting; the configuration's own check names it.
    return {
      kind: "untested",
      detail:
        "this account reaches it, but the drive's settings do not read, so whether Codex's own sandbox applies is unknown",
    };
  }
}

function reachablePart(names: string, sandbox: CodexReach | undefined): string {
  if (sandbox === undefined) return `reachable: ${names}`;
  return sandbox.kind === "untested"
    ? `could not be tested: ${names} (${sandbox.detail})`
    : `reachable: ${names} (${sandbox.detail})`;
}

const warnsOnReachable = (sandbox: CodexReach | undefined): boolean =>
  sandbox?.kind !== "untested";

/** One line of the report: what was found of each named thing, the reachable first. */
function reported(
  id: string,
  found: readonly (readonly [name: string, reach: Reach])[],
  sandbox: CodexReach | undefined,
): DoctorCheck {
  const named = (is: Reach["is"]) =>
    found.flatMap(([name, reach]) => (reach.is === is ? [name] : []));
  const parts = (["reachable", "denied", "absent"] as const).flatMap((is) => {
    const names = named(is).join(", ");
    if (names === "") return [];
    if (is === "reachable") return [reachablePart(names, sandbox)];
    return [`${is === "absent" ? "not there" : is}: ${names}`];
  });
  const failed = found.flatMap(([name, reach]) =>
    reach.is === "untested" ? [`${name} (${reach.why})`] : [],
  );
  if (failed.length > 0)
    parts.push(`could not be tested: ${failed.join(", ")}`);
  const detail = parts.join("; ");
  if (named("reachable").length > 0 && warnsOnReachable(sandbox))
    return check(id, "warn", detail, FIX);
  return check(
    id,
    failed.length > 0 || named("reachable").length > 0 ? "skip" : "pass",
    detail,
  );
}

/** The names of the variables that look like credentials; no value is part of it. */
function environmentCheck(id: string, env: Environment): DoctorCheck {
  const names = Object.keys(env)
    .filter((name) => env[name] && CREDENTIAL.test(name))
    .sort((a, b) => (a < b ? -1 : 1));
  return names.length === 0
    ? check(
        id,
        "pass",
        "no variable is named like a credential; one under another name is not noticed",
      )
    : check(id, "warn", `reachable: ${names.join(", ")}`, FIX);
}

/** For each recorded tool a drive has a pass for: the private places, the network and the credentials that pass can reach from here. */
export async function passReachChecks(
  record: InstallationRecord,
  {
    env = process.env as Environment,
    outside = OUTSIDE,
    platform = process.platform as string,
    probe = undefined as readonly string[] | undefined,
    timeoutSec = undefined as number | undefined,
    offline = false,
  } = {},
): Promise<DoctorCheck[]> {
  const tools = record.tools.filter(({ id }) => harnessOfRuntime(id) !== null);
  if (tools.length === 0)
    return [check("pass:*", "skip", "no recorded tool has a drive pass")];
  if (!PROBED.includes(platform))
    return [
      check(
        "pass:*",
        "skip",
        `what a drive's pass can reach is not probed on ${platform}`,
      ),
    ];
  const [direct, places] = await Promise.all([
    offline ? undefined : connectionReach(outside),
    placesReach(env, probe, timeoutSec),
  ]);
  const proxy = Object.keys(env).find((name) => env[name] && PROXY.test(name));
  const network =
    direct?.is === "denied" && proxy !== undefined
      ? untested(`no direct connection, but ${proxy} names a proxy`)
      : direct;
  const address = `${outside.host}:${outside.port}, the one address asked, which no pass needs; asked with one connection, nothing sent; --offline leaves it out`;
  return tools.flatMap(({ id }) => {
    const sandbox = ownSandbox(id);
    return [
      reported(
        `pass:${id}:places`,
        places.map(([place, reach]) => [`~/${place}`, reach]),
        sandbox,
      ),
      network === undefined
        ? check(
            `pass:${id}:network`,
            "skip",
            "could not be tested (switched off)",
          )
        : reported(`pass:${id}:network`, [[address, network]], sandbox),
      environmentCheck(`pass:${id}:environment`, env),
    ];
  });
}
