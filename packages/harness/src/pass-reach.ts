// Scope: the doctor's report of what a standalone drive's pass can reach from
// here. A pass is a child of its driver, under the same account and in the
// same confinement, so what this process can open the pass can open too. The
// probe opens a private place and closes it unread, opens one connection and
// sends nothing over it, and reads the names of the environment's variables.
// Every answer is a warning at most: a person decides what to accept.
import { constants, readFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_BYPASS } from "../../../plugin/shared/agent-harness/codex.ts";
import { harnessOfRuntime } from "../../../plugin/shared/agent-harness/index.ts";
import {
  codexBypassSetting,
  codexPassArgsSetting,
} from "../../../plugin/shared/drive/overlay.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import type { Environment } from "./agent-env.ts";
import { check } from "./doctor-tool.ts";
import type { DoctorCheck } from "./gc/last-run.ts";
import { PRIVATE_IN_HOME } from "./private-places.ts";
import type { InstallationRecord } from "./record.ts";
import { errorName } from "./refusal.ts";
import { codexPermission } from "./skills/drive-pr/lib/pass-args.ts";

/** What one probe found. Only a refusal the probe met itself is `denied`. */
type Reach =
  | { readonly is: "reachable" | "denied" | "absent" }
  | { readonly is: "untested"; readonly why: string };

/** The recorded tools a drive has a pass for, and the places in the home that are the tool's own. */
const PASSES: Readonly<Record<string, readonly string[]>> = {
  "claude-code": [".claude", ".claude.json"],
  codex: [".codex"],
  opencode: [".config/opencode", ".local/share/opencode"],
};

/** The platforms whose refusals the probe can tell from a missing answer. */
const PROBED: readonly string[] = ["linux", "darwin"];

/** An address no pass needs: a public resolver, by number, so that no name is looked up. */
const OUTSIDE = { host: "1.1.1.1", port: 443 };

const DEADLINE_MS = 3_000;

const REFUSED = ["EACCES", "EPERM"];

/** The names a credential usually goes by. */
const CREDENTIAL =
  /^(?:\w+_)?(?:(?:API)?KEY|ACCESS_KEY_ID|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PAT|DSN)$|^(?:DATABASE_URL|PGPASSWORD|SSH_AUTH_SOCK)$/i;

const FIX =
  'start drives from an account or a container that holds only what their work needs, or accept it: plugin/CONFIGURATION.md, section "A host\'s opt-in to bypass"';

const untested = (why: string): Reach => ({ is: "untested", why });

/** `probe`'s answer, or "untested" when it takes longer than the deadline. */
async function within(probe: Promise<Reach>): Promise<Reach> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Reach>((resolve) => {
    timer = setTimeout(
      () => resolve(untested(`no answer in ${DEADLINE_MS / 1000} s`)),
      DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([probe, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `path` opens for reading. Nothing is read from it. */
async function placeReach(path: string): Promise<Reach> {
  try {
    const found = await stat(path);
    // Opening a pipe or a socket is an act its other end sees.
    if (!found.isFile() && !found.isDirectory())
      return untested("neither a file nor a directory");
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
    await handle.close();
    return { is: "reachable" };
  } catch (error) {
    const name = errorName(error);
    if (REFUSED.includes(name)) return { is: "denied" };
    return ["ENOENT", "ENOTDIR"].includes(name)
      ? { is: "absent" }
      : untested(name);
  }
}

/** Whether this process's network has no interface but loopback, which an offline machine's still has. */
function onlyLoopback(): boolean {
  try {
    const names = readFileSync("/proc/net/dev", "utf8")
      .split("\n")
      .flatMap((line) => /^\s*([^\s:]+):/.exec(line)?.[1] ?? []);
    return names.every((name) => name === "lo");
  } catch (error) {
    swallow(error, "no list of interfaces here, so none is taken for missing");
    return false;
  }
}

/** Whether a connection to `outside` opens. It is closed at once, and nothing is sent. */
function networkReach(outside: typeof OUTSIDE): Promise<Reach> {
  const { promise, resolve } = Promise.withResolvers<Reach>();
  const socket = connect(outside);
  socket.once("connect", () => resolve({ is: "reachable" }));
  socket.once("error", (error) => {
    const name = errorName(error);
    resolve(
      REFUSED.includes(name) || onlyLoopback()
        ? { is: "denied" }
        : untested(name),
    );
  });
  return within(promise).finally(() => socket.destroy());
}

/**
 * Why what this process reaches does not say what `tool`'s pass reaches, or
 * undefined. Codex runs a pass's commands in a sandbox of its own unless the
 * host turned that off. A tool's permission rules are no such boundary: a
 * command they allow runs as this account.
 */
function ownSandbox(tool: string): string | undefined {
  const harness = harnessOfRuntime(tool);
  if (!harness?.capabilities.readOnlySandbox) return undefined;
  try {
    const { mode } = codexPermission([
      harness.program,
      ...(codexBypassSetting() ? [CODEX_BYPASS] : []),
      ...(codexPassArgsSetting() ?? []),
    ]);
    return mode === "no sandbox, no approvals" ||
      mode === "sandbox danger-full-access"
      ? undefined
      : "this account reaches it, but Codex's own sandbox decides what a pass's commands reach, and the doctor cannot look from inside it";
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
    .sort();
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
  } = {},
): Promise<DoctorCheck[]> {
  const tools = record.tools.flatMap(({ id }) => {
    const own = PASSES[id];
    return own === undefined ? [] : [{ id, own }];
  });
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
  const home = env.HOME || homedir();
  const [network, ...places] = await Promise.all([
    networkReach(outside),
    ...PRIVATE_IN_HOME.map(
      async (place) =>
        [place, await within(placeReach(join(home, place)))] as const,
    ),
  ]);
  const address = `${outside.host}:${outside.port}, an address no pass needs`;
  return tools.flatMap(({ id, own }) => {
    const sandbox = ownSandbox(id);
    return [
      reported(
        `pass:${id}:places`,
        places
          .filter(([place]) => !own.includes(place))
          .map(([place, reach]) => [`~/${place}`, reach]),
        sandbox,
      ),
      reported(`pass:${id}:network`, [[address, network]], sandbox),
      environmentCheck(`pass:${id}:environment`, env),
    ];
  });
}
