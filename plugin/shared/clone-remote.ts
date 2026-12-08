/**
 * What every read through a local clone of a GitHub repository checks
 * before it trusts the clone to reach the forge itself (`clone-file.ts`
 * for a file, `clone-refs.ts` for the branch tips and tags): the clone's
 * remote has exactly one URL, which no `url.<base>.insteadOf` rule
 * rewrites, naming `github.com` and the repository asked for. Each Git call
 * keeps to the read's one deadline, and a call that fails is `unreadable`
 * with Git's own message, so the caller reads on the forge instead.
 */
import { remoteName } from "./consumer.ts";
import { failed, ok, type Outcome } from "./outcome.ts";
import { git, gitIdentityEnv } from "./proc.ts";
import { GIT_READ_FLAGS, oneLine } from "./repo-command.ts";
import { currentMs } from "./time.ts";

/** The forge host whose repositories a clone may be read for. */
export const FORGE_HOST = "github.com";

/** A read through the clone, or why the clone could not be trusted to make it. */
export type CloneRead<T> = Outcome<T, "unreadable">;

export const unreadable = (reason: string): CloneRead<never> =>
  failed("unreadable", reason);

/**
 * The repository (`owner/name`, lower case) a GitHub URL names on
 * `FORGE_HOST`: the `https`, `ssh` and scp-like forms, with or without
 * `.git`; null for another host, another form or extra path.
 */
export function forgeRepositoryOf(url: string): string | null {
  const text = url.trim();
  const scp = /^(?:git@)?([^:/\s]+):(?!\/\/)([^\s]+)$/.exec(text);
  let host: string;
  let path: string;
  if (scp !== null && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    host = scp[1] ?? "";
    path = scp[2] ?? "";
  } else {
    if (!URL.canParse(text)) return null;
    const parsed = new URL(text);
    if (!["https:", "ssh:"].includes(parsed.protocol) || parsed.port !== "")
      return null;
    host = parsed.hostname;
    path = parsed.pathname.replace(/^\//, "");
  }
  const named = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(path);
  return host.toLowerCase() === FORGE_HOST && named !== null
    ? `${named[1]}/${named[2]}`.toLowerCase()
    : null;
}

/** A Git call in `root` that reads, with the seconds `deadline` leaves; its output, or Git's own message. */
export async function gitRead(
  root: string,
  args: string[],
  deadline: number,
): Promise<CloneRead<string>> {
  const left = Math.ceil((deadline - currentMs()) / 1000);
  if (left <= 0)
    return unreadable(`the clone read's deadline passed before git ${args[0]}`);
  const result = await git(["-C", root, ...GIT_READ_FLAGS, ...args], {
    env: gitIdentityEnv(),
    stderr: "pipe",
    timeoutSec: left,
  });
  if (result.code === 0) return ok(result.stdout);
  const said = oneLine(result.stderrTail || result.stderr);
  return unreadable(
    `git ${args[0]} failed: ${said === "" ? `exit ${result.code}` : said}`,
  );
}

/** The one URL the clone's remote fetches from, checked to be the forge's `repository`. */
export async function forgeUrl(
  root: string,
  repository: string,
  deadline: number,
): Promise<CloneRead<string>> {
  let remote: string;
  try {
    remote = remoteName(root);
  } catch (error) {
    return unreadable(error instanceof Error ? error.message : String(error));
  }
  const urls = await gitRead(
    root,
    ["config", "--get-all", `remote.${remote}.url`],
    deadline,
  );
  if (!urls.ok) return urls;
  const listed = urls.value.split("\n").filter((line) => line.trim() !== "");
  const url = listed[0]?.trim() ?? "";
  if (listed.length !== 1)
    return unreadable(
      `the clone's remote ${remote} has ${listed.length} URLs, not one`,
    );
  const effective = await gitRead(
    root,
    ["ls-remote", "--get-url", url],
    deadline,
  );
  if (!effective.ok) return effective;
  if (effective.value.trim() !== url)
    return unreadable(
      `a url.<base>.insteadOf rule redirects the clone's remote ${remote}`,
    );
  if (forgeRepositoryOf(url) !== repository.toLowerCase())
    return unreadable(
      `the clone's remote ${remote} does not name ${repository} on ${FORGE_HOST}`,
    );
  return ok(url);
}
