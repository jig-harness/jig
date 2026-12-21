import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { isRecord } from "../lib/record.ts";

const systemDirs =
  process.platform === "win32"
    ? [
        join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd"),
      ]
    : ["/usr/local/bin", "/usr/bin", "/bin"];

// System directories come first, so a planted executable can only win where
// no system directory has the tool. The caller's own entries follow, minus
// relative ones and any inside the checkout or the temp directory.
const untrusted = [process.cwd(), tmpdir()].map((dir) => resolve(dir));
const callerDirs = (process.env.PATH ?? "").split(delimiter).filter(
  (dir) =>
    isAbsolute(dir) &&
    !untrusted.some((root) => {
      const rel = relative(root, resolve(dir));
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    }),
);
const toolPath = [...systemDirs, ...callerDirs].join(delimiter);

const git = (...args: string[]) =>
  spawnSync("git", args, { encoding: "utf8", env: { PATH: toolPath } });

// The package's own JavaScript launcher, run by Bun: a .bin shim is a shell
// script or a Windows .cmd file, neither of which Bun can execute as a script.
const fallow = join(import.meta.dir, "../node_modules/fallow/bin/fallow");

// Git skips exhaustive rename detection once a diff's sources times its
// destinations pass its default limit, and fallow then reads a function that
// only moved as new. A long-lived program branch sits near that limit, so the
// audit lifts it for fallow's own git calls.
const RENAME_LIMIT = "100000";

/** The variables that add `diff.renameLimit` after any config `env` already carries. */
export function renameLimitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? "0");
  const index = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: "diff.renameLimit",
    [`GIT_CONFIG_VALUE_${index}`]: RENAME_LIMIT,
  };
}

function gitError(result: ReturnType<typeof git>): string {
  return result.error?.message ?? result.stderr.trim();
}

function readEventPayload(
  path: string,
): { payload: unknown } | { error: string } {
  try {
    return { payload: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      error: `could not read the pull_request event payload ${path}: ${detail}`,
    };
  }
}

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function eventComparison(
  payload: unknown,
): { ref: string } | { error: string } {
  const request = isRecord(payload) ? payload.pull_request : undefined;
  const base = isRecord(request) ? request.base : undefined;
  const head = isRecord(request) ? request.head : undefined;
  const sha = isRecord(base) ? base.sha : undefined;
  if (typeof sha !== "string" || !COMMIT_SHA.test(sha))
    return { error: "the pull_request event payload has no base commit SHA" };

  const parents = git("rev-list", "--parents", "-n", "1", "HEAD");
  if (parents.status !== 0)
    return { error: `cannot read HEAD's parents: ${gitError(parents)}` };
  const [, first, second, ...more] = parents.stdout.trim().split(" ");
  if (
    !isRecord(head) ||
    first === undefined ||
    second !== head.sha ||
    more.length
  )
    return { ref: sha };

  // GitHub may build the merge against a later base than the event recorded.
  // Use that exact parent when it descends from the event base.
  const descendant = git("merge-base", "--is-ancestor", sha, first);
  switch (descendant.status) {
    case 0:
      return { ref: first };
    case 1:
      return { ref: sha };
    default:
      return {
        error: `cannot verify HEAD's base parent: ${gitError(descendant)}`,
      };
  }
}

/** PR metadata only belongs to the CI checkout, never to a nested audit. */
function pullRequestBaseRef(
  env: Readonly<Record<string, string | undefined>>,
): { ref: string } | { error: string } | null {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return null;
  const workspace = env.GITHUB_WORKSPACE;
  if (!workspace)
    return { error: "the pull_request event has no GitHub workspace" };
  if (realpathSync(workspace) !== realpathSync(process.cwd())) return null;
  const path = env.GITHUB_EVENT_PATH;
  if (!path)
    return {
      error:
        "could not read the pull_request event payload: $GITHUB_EVENT_PATH is not set",
    };
  const read = readEventPayload(path);
  return "error" in read ? read : eventComparison(read.payload);
}

function defaultRemoteRef(): { ref: string } | { error: string } {
  const defaultRef = git("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  if (defaultRef.status !== 0 && defaultRef.status !== 1)
    return { error: `cannot read origin/HEAD: ${gitError(defaultRef)}` };
  // CI can fetch the remote branches without setting origin/HEAD.
  return { ref: defaultRef.stdout.trim() || "refs/remotes/origin/main" };
}

function mergeBase(): { ref: string; commit: string } | string {
  const shallow = git("rev-parse", "--is-shallow-repository");
  if (shallow.status !== 0)
    return `cannot read checkout history: ${gitError(shallow)}`;
  if (shallow.stdout.trim() === "true")
    return "the checkout is shallow. Fetch the full history (git fetch --unshallow) and rerun.";

  const target = pullRequestBaseRef(process.env) ?? defaultRemoteRef();
  if ("error" in target) return target.error;
  const base = git("merge-base", "HEAD", target.ref);
  if (base.status !== 0)
    return `cannot find a merge base with ${target.ref}. Fetch the comparison commit and check that it shares history with HEAD.`;
  return { ref: target.ref, commit: base.stdout.trim() };
}

async function audit(): Promise<number> {
  if (process.argv.length > 2)
    return couldNotCheck("audit", "the gate takes no arguments");
  try {
    const base = mergeBase();
    if (typeof base === "string") return couldNotCheck("audit", base);
    const { ref, commit } = base;
    const cache = resolve("node_modules/.cache/fallow");
    mkdirSync(cache, { recursive: true });
    console.log(`audit: base ${commit} (merge base with ${ref})`);
    return await Bun.spawn(
      [process.execPath, fallow, "audit", "-q", "--changed-since", commit],
      {
        env: {
          ...process.env,
          ...renameLimitEnv(process.env),
          PATH: toolPath,
          TMPDIR: cache,
        },
        stdout: "inherit",
        stderr: "inherit",
      },
    ).exited;
  } catch (error: unknown) {
    return couldNotCheck(
      "audit",
      error instanceof Error ? error.message : String(error),
    );
  }
}

if (import.meta.main) cli(audit);
