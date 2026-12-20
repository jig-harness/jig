// Scope: every place this checkout reads from or publishes to, as git itself
// resolves them: the fetch and the push addresses of every remote, the remotes
// a branch names by address, and the repository gh was told to use instead.
import childProcess from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { personEnv } from "../agent-env.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";

/** A repository on a forge. */
export interface Remote {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  /** The pull request the run is about, whose base and head are both proven. */
  readonly pull?: number;
  /** The issue the run is about: it must answer, so the number is no guess. */
  readonly item?: number;
}

/** The recorded git and the environment it is run with, which is that of the work it speaks for. */
export interface Git {
  readonly program: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const GIT_MS = 5_000;

/** Why a git run gave no answer: the system's error, the signal or the exit status. */
const failureOf = (run: childProcess.SpawnSyncReturns<string>): string =>
  run.error !== undefined
    ? errorName(run.error)
    : run.signal !== null
      ? `ended by ${run.signal}`
      : `exit status ${run.status}`;

/** Runs the recorded git in `cwd`; an exit code in `accepted` is an answer. What git says of a failure goes to standard error. */
function git(
  { program, env }: Git,
  cwd: string,
  args: readonly string[],
  accepted: readonly number[] = [0],
): Outcome<string> {
  const run = childProcess.spawnSync(program, [...args], {
    cwd,
    env: personEnv(env),
    encoding: "utf8",
    timeout: GIT_MS,
    maxBuffer: 1 << 20,
    shell: false,
    windowsHide: true,
  });
  if (run.error === undefined && accepted.includes(run.status ?? -1))
    return ok(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  return refuse(
    "authority-unverified",
    `git could not list where this checkout publishes (git ${args[0]}: ${failureOf(run)})`,
  );
}

/** The settings whose names match, as names and values. */
function settings(
  program: Git,
  cwd: string,
  names: string,
): Outcome<readonly { readonly name: string; readonly value: string }[]> {
  // Exit code 1 says that no such setting exists.
  const listed = git(
    program,
    cwd,
    ["config", "-z", "--get-regexp", names],
    [0, 1],
  );
  if (!listed.ok) return listed;
  const entries = listed.value.split("\0").filter((entry) => entry !== "");
  return ok(
    entries.map((entry) => {
      const [name = "", ...value] = entry.split("\n");
      return { name, value: value.join("\n") };
    }),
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
function remoteOf(address: string): Remote | undefined {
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
  program: Git,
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

/** The addresses branch settings give in place of a remote's name, after git's rewriting of them. */
function directAddresses(
  program: Git,
  cwd: string,
  remotes: readonly string[],
): Outcome<readonly string[]> {
  const named = settings(program, cwd, BRANCH_SETTINGS);
  if (!named.ok) return named;
  const direct = new Set(
    named.value
      .map(({ value }) => value)
      .filter((value) => value !== "." && !remotes.includes(value)),
  );
  if (direct.size === 0) return ok([]);
  // Git shows how it rewrites such an address for fetching only.
  const forPush = settings(program, cwd, "^url[.].*[.]pushinsteadof$");
  if (!forPush.ok) return forPush;
  if (forPush.value.length > 0)
    return refuse(
      "authority-unverified",
      "a branch of this checkout names a remote by address while url.<base>.pushInsteadOf is set, so where it publishes cannot be read",
    );
  const found: string[] = [];
  for (const address of direct) {
    const used = git(program, cwd, ["ls-remote", "--get-url", "--", address]);
    if (!used.ok) return used;
    found.push(...lines(used.value));
  }
  return ok(found);
}

/** Every address the checkout in `cwd` uses, each once. */
function addresses(program: Git, cwd: string): Outcome<readonly string[]> {
  // Git reads such a file only on its branches, where the skill will be later.
  const later = settings(program, cwd, "^includeif[.]onbranch:");
  if (!later.ok) return later;
  if (later.value.length > 0)
    return refuse(
      "authority-unverified",
      "git includes other settings on some branches of this checkout (includeIf onbranch), so where those publish cannot be read",
    );
  const named = git(program, cwd, ["remote"]);
  if (!named.ok) return named;
  const remotes = lines(named.value);
  const found: string[] = [];
  for (const remote of remotes) {
    const used = addressesOf(program, cwd, remote);
    if (!used.ok) return used;
    found.push(...used.value);
  }
  const direct = directAddresses(program, cwd, remotes);
  return direct.ok ? ok([...new Set([...found, ...direct.value])]) : direct;
}

/** The repositories `gh repo set-default` wrote down, as gh reads them; `base` is the remote itself. */
function resolvedByGh(
  program: Git,
  cwd: string,
  hosts: readonly string[],
): Outcome<readonly Remote[]> {
  const set = settings(program, cwd, "^remote[.].*[.]gh-resolved$");
  if (!set.ok) return set;
  const found: Remote[] = [];
  for (const { value } of set.value) {
    if (value === "base") continue;
    const parts = value.split("/");
    const [name = "", owner = "", host] = parts.reverse();
    const named = (host === undefined ? hosts : [host]).map((on) =>
      parts.length > 3 ? undefined : remoteOf(`https://${on}/${owner}/${name}`),
    );
    for (const remote of named) {
      if (remote === undefined)
        return refuse(
          "authority-unverified",
          "a gh-resolved setting of this checkout names no repository on a forge",
        );
      found.push(remote);
    }
  }
  return ok(found);
}

/** The forge hosts of `remotes`, each once. */
export const hostsOf = (remotes: readonly Remote[]): string[] => [
  ...new Set(remotes.map(({ host }) => host)),
];

/** `remotes`, each repository once. */
export const distinct = (remotes: readonly Remote[]): Remote[] => [
  ...new Map(
    remotes.map((remote) => [
      `${remote.host}/${remote.owner}/${remote.name}#${remote.pull ?? ""}/${remote.item ?? ""}`.toLowerCase(),
      remote,
    ]),
  ).values(),
];

/** The top of the working tree `cwd` is in, and of the main one it is linked to. */
export function workingTrees(
  program: Git,
  cwd: string,
): Outcome<readonly string[]> {
  const found = git(program, cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  ]);
  if (!found.ok) return found;
  const [top, common, ...others] = lines(found.value);
  // An older git prints an option it does not know back as its answer.
  return top !== undefined &&
    common !== undefined &&
    others.length === 0 &&
    isAbsolute(top) &&
    isAbsolute(common)
    ? ok([top, dirname(common)])
    : refuse(
        "authority-unverified",
        "git did not say which working trees this checkout has; it needs git 2.31 or later",
      );
}

/** The repositories a push to `destination`, a remote's name or an address, reaches. */
export function pushRemotes(
  program: Git,
  cwd: string,
  destination: string,
): Outcome<readonly Remote[]> {
  const named = git(program, cwd, ["remote"]);
  if (!named.ok) return named;
  const direct = !lines(named.value).includes(destination);
  if (direct) {
    const forPush = settings(program, cwd, "^url[.].*[.]pushinsteadof$");
    if (!forPush.ok) return forPush;
    if (forPush.value.length > 0)
      return refuse(
        "authority-unverified",
        "a push names an address while url.<base>.pushInsteadOf is set, so where it publishes cannot be read",
      );
  }
  const used = direct
    ? ok([destination])
    : addressesOf(program, cwd, destination);
  if (!used.ok) return used;
  const found = used.value.map(remoteOf);
  return found.length > 0 && found.every((remote) => remote !== undefined)
    ? ok(found)
    : refuse(
        "authority-unverified",
        "the push names no repository on a forge, so nothing can say whether it is managed",
      );
}

/** Every repository the checkout reads from or publishes to; one that is on no forge refuses. */
export function forgeRemotes(
  program: Git,
  cwd: string,
): Outcome<readonly Remote[]> {
  const used = addresses(program, cwd);
  if (!used.ok) return used;
  const remotes: Remote[] = [];
  for (const address of used.value) {
    const remote = remoteOf(address);
    if (remote === undefined)
      return refuse(
        "authority-unverified",
        "a remote of this checkout is not a repository on a forge, so nothing can say whether it is managed",
      );
    remotes.push(remote);
  }
  if (remotes.length === 0)
    return refuse(
      "authority-unverified",
      "this directory has no forge remote, so nothing can say whether it is managed",
    );
  const resolved = resolvedByGh(program, cwd, hostsOf(remotes));
  return resolved.ok ? ok(distinct([...remotes, ...resolved.value])) : resolved;
}
