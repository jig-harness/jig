// Scope: every place this checkout reads from or publishes to, as git itself
// resolves them: the fetch and the push addresses of every remote, and the
// remotes a branch names by address.
import childProcess from "node:child_process";
import { personEnv } from "./agent-env.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

/** A repository on a forge. */
export interface Remote {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

const GIT_MS = 5_000;

/** Runs the recorded git in `cwd`; an exit code in `accepted` is an answer. */
function git(
  program: string,
  cwd: string,
  args: readonly string[],
  accepted: readonly number[] = [0],
): Outcome<string> {
  const run = childProcess.spawnSync(program, [...args], {
    cwd,
    env: personEnv(process.env),
    encoding: "utf8",
    timeout: GIT_MS,
    maxBuffer: 1 << 20,
    shell: false,
    windowsHide: true,
  });
  return run.error === undefined && accepted.includes(run.status ?? -1)
    ? ok(run.stdout)
    : refuse(
        "authority-unverified",
        `git could not list where this checkout publishes (git ${args[0]})`,
      );
}

const lines = (output: string): string[] =>
  output.split("\n").filter((line) => line !== "");

const SEGMENT = "[A-Za-z0-9._-]+";
const WITH_SCHEME = new RegExp(
  String.raw`^(?:https?|ssh|git)://(?:[^/@]*@)?([^/@]+)/(${SEGMENT})/(${SEGMENT}?)(?:\.git)?/?$`,
);
const SCP_LIKE = new RegExp(
  String.raw`^(?:[^/@:]+@)?([^/@:]+):/?(${SEGMENT})/(${SEGMENT}?)(?:\.git)?/?$`,
);

/** The repository an address names, or undefined when it names none on a forge. */
export function remoteOf(address: string): Remote | undefined {
  const [, host, owner, name] =
    WITH_SCHEME.exec(address) ?? SCP_LIKE.exec(address) ?? [];
  if (!host || !owner || !name || /^\.+$/.test(owner) || /^\.+$/.test(name))
    return undefined;
  // A port in an SSH address says nothing about where the forge's API is.
  const named = address.startsWith("ssh:") ? host.replace(/:\d+$/, "") : host;
  return { host: named.toLowerCase(), owner, name };
}

/** The branch settings that name a remote, or an address in its place. */
const BRANCH_SETTINGS =
  "^(remote[.]pushdefault|branch[.].*[.](remote|pushremote))$";

/** The addresses git uses for one remote, in both directions. */
function addressesOf(
  program: string,
  cwd: string,
  remote: string,
): Outcome<readonly string[]> {
  const fetch = git(program, cwd, ["remote", "get-url", "--all", "--", remote]);
  if (!fetch.ok) return fetch;
  const push = git(program, cwd, [
    "remote",
    "get-url",
    "--push",
    "--all",
    "--",
    remote,
  ]);
  return push.ok ? ok([...lines(fetch.value), ...lines(push.value)]) : push;
}

/** Every address the checkout in `cwd` uses, each once. */
function addresses(program: string, cwd: string): Outcome<readonly string[]> {
  const named = git(program, cwd, ["remote"]);
  if (!named.ok) return named;
  const remotes = lines(named.value);
  const found: string[] = [];
  for (const remote of remotes) {
    const used = addressesOf(program, cwd, remote);
    if (!used.ok) return used;
    found.push(...used.value);
  }
  // Exit code 1 says that no such setting exists.
  const settings = git(
    program,
    cwd,
    ["config", "--get-regexp", BRANCH_SETTINGS],
    [0, 1],
  );
  if (!settings.ok) return settings;
  const direct = lines(settings.value)
    .map((line) => line.slice(line.indexOf(" ") + 1))
    .filter((value) => value !== "." && !remotes.includes(value));
  return ok([...new Set([...found, ...direct])]);
}

/** Every repository the checkout reads from or publishes to; one that is on no forge refuses. */
export function forgeRemotes(
  program: string,
  cwd: string,
): Outcome<readonly Remote[]> {
  const used = addresses(program, cwd);
  if (!used.ok) return used;
  const remotes = new Map<string, Remote>();
  for (const address of used.value) {
    const remote = remoteOf(address);
    if (remote === undefined)
      return refuse(
        "authority-unverified",
        "a remote of this checkout is not a repository on a forge, so nothing can say whether it is managed",
      );
    const key = `${remote.host}/${remote.owner}/${remote.name}`.toLowerCase();
    remotes.set(key, remote);
  }
  return remotes.size === 0
    ? refuse(
        "authority-unverified",
        "this directory has no forge remote, so nothing can say whether it is managed",
      )
    : ok([...remotes.values()]);
}
