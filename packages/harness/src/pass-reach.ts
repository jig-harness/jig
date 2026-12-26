// Scope: the doctor's report of what a standalone drive's pass can reach from
// here. A pass is a child of its driver, under the same account and in the
// same confinement, so what a child of this process can open the pass can
// open too. The probe opens a private place and closes it unread, opens one
// connection and sends nothing over it, and reads the names of the
// environment's variables. Every answer is a warning at most: a person
// decides what to accept.
import { CODEX_BYPASS } from "../../../plugin/shared/agent-harness/codex.ts";
import { harnessOfRuntime } from "../../../plugin/shared/agent-harness/index.ts";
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
import { codexPermission } from "./skills/drive-pr/lib/pass-args.ts";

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

/**
 * Why what this process reaches does not say what `tool`'s pass reaches, or
 * undefined. Codex runs a pass's commands in a sandbox of its own unless the
 * host turned that off. A tool's permission rules are no such boundary: a
 * command they allow runs as this account.
 */
function sandboxReason(mode: string | null): string | undefined {
  if (
    mode === "no sandbox, no approvals" ||
    mode === "sandbox danger-full-access"
  )
    return undefined;
  return mode?.startsWith("sandbox ")
    ? "this account reaches it, but drive.codex_pass_args sets a sandbox for a pass's commands, and the doctor cannot look from inside one"
    : "this account reaches it, but Codex's own configuration decides whether a sandbox holds a pass's commands, and the doctor cannot look from inside one";
}

function ownSandbox(tool: string): string | undefined {
  const harness = harnessOfRuntime(tool);
  if (!harness?.capabilities.readOnlySandbox) return undefined;
  try {
    const { mode } = codexPermission([
      harness.program,
      ...(codexBypassSetting() ? [CODEX_BYPASS] : []),
      ...(codexPassArgsSetting() ?? []),
    ]);
    return sandboxReason(mode);
  } catch {
    // The error can quote the setting; the configuration's own check names it.
    return "this account reaches it, but the drive's settings do not read, so whether Codex's own sandbox applies is unknown";
  }
}

/** One line of the report: what was found of each named thing, the reachable first. */
function reported(
  id: string,
  found: readonly (readonly [name: string, reach: Reach])[],
  sandbox: string | undefined,
): DoctorCheck {
  const named = (is: Reach["is"]) =>
    found.flatMap(([name, reach]) => (reach.is === is ? [name] : []));
  const parts = (["reachable", "denied", "absent"] as const).flatMap((is) => {
    const names = named(is).join(", ");
    if (names === "") return [];
    if (is === "reachable" && sandbox !== undefined)
      return [`could not be tested: ${names} (${sandbox})`];
    return [`${is === "absent" ? "not there" : is}: ${names}`];
  });
  const failed = found.flatMap(([name, reach]) =>
    reach.is === "untested" ? [`${name} (${reach.why})`] : [],
  );
  if (failed.length > 0)
    parts.push(`could not be tested: ${failed.join(", ")}`);
  const detail = parts.join("; ");
  if (named("reachable").length > 0 && sandbox === undefined)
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
