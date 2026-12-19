// Scope: reading a forge to learn whether a repository is managed: a small
// port, and its GitHub REST adapter. Every read is bounded in size and time,
// follows no redirect, sends the credential only to the address the
// installation record names, and is tried once more only when no answer came.
import childProcess from "node:child_process";
import { type Environment, personEnv } from "./agent-env.ts";
import { type InstallationRecord, LOOPBACK } from "./record.ts";
import { errorName, ok } from "./refusal.ts";
import { parseJson } from "./shape.ts";

export type Answer =
  | {
      readonly status: number;
      readonly header: (name: string) => string;
      /** The answer's JSON; undefined when it has none to give. */
      readonly body: unknown;
      /** Why the answer has no body to read. */
      readonly unreadable?: "larger than 1 MiB" | "not JSON";
    }
  | { readonly unanswered: string };

export interface ForgeReader {
  get(path: string): Promise<Answer>;
}

const BODY_BYTES = 1 << 20;

/** The answer's bytes, or undefined once there are too many of them. */
async function bounded(response: Response): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function bodyOf(
  bytes: Buffer | undefined,
): Pick<Extract<Answer, { status: number }>, "body" | "unreadable"> {
  if (bytes === undefined)
    return { body: undefined, unreadable: "larger than 1 MiB" };
  const read = parseJson(bytes.toString("utf8"), (value) => ok(value), "-");
  return read.ok
    ? { body: read.value }
    : { body: undefined, unreadable: "not JSON" };
}

/**
 * `fetch`, past any proxy for an address on this machine: a proxy has no
 * business with a credential meant for it. Bun reads the proxy variables while
 * it is called and has no option to do without, so they are set for the call.
 */
function fetchDirectly(
  url: string,
  init: BunFetchRequestInit,
): Promise<Response> {
  if (!LOOPBACK.test(new URL(url).hostname)) return fetch(url, init);
  const before = PROXY_EXCEPTIONS.map((name) => process.env[name]);
  for (const name of PROXY_EXCEPTIONS) process.env[name] = "*";
  try {
    return fetch(url, init);
  } finally {
    for (const [index, name] of PROXY_EXCEPTIONS.entries()) {
      const value = before[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
const PROXY_EXCEPTIONS = ["NO_PROXY", "no_proxy"] as const;

async function readOnce(
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<Answer> {
  try {
    const response = await fetchDirectly(url, {
      headers,
      signal,
      redirect: "manual",
      // An environment variable can turn certificate checks off; not here.
      tls: { rejectUnauthorized: true },
    });
    return {
      status: response.status,
      header: (name) => response.headers.get(name) ?? "",
      ...bodyOf(await bounded(response)),
    };
  } catch (error) {
    return { unanswered: errorName(error) };
  }
}

export function githubReader(
  apiBase: string,
  token: string | undefined,
  signal: AbortSignal,
): ForgeReader {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "jig-harness",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
  let end = apiBase.length;
  while (end > 0 && apiBase.charAt(end - 1) === "/") end--;
  const base = apiBase.slice(0, end);
  return {
    get: async (path) => {
      const url = `${base}${path}`;
      const first = await readOnce(url, headers, signal);
      return "unanswered" in first && !signal.aborted
        ? readOnce(url, headers, signal)
        : first;
    },
  };
}

const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const GH_MS = 5_000;

/** The variables gh itself reads a host's token from. */
const tokenNames = (host: string): readonly string[] =>
  host === "github.com" || host.endsWith(".ghe.com")
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

/** Why gh gave no token; what it printed may hold one, so only how it ended is said. */
function ghFailure(run: childProcess.SpawnSyncReturns<string>): string {
  if (run.error !== undefined) return errorName(run.error);
  if (run.signal !== null) return `ended by ${run.signal}`;
  return run.status === 0 ? "it printed no token" : `exit status ${run.status}`;
}

/** The person's own token for `host`: from the environment, or from the recorded gh; a gh that gives none is told to `say`. */
export function forgeToken(
  host: string,
  programs: InstallationRecord["programs"],
  cwd: string,
  env: Environment,
  say: (line: string) => void,
): string | undefined {
  const named = tokenNames(host)
    .map((name) => env[name] ?? "")
    .find((value) => TOKEN.test(value));
  if (named !== undefined || programs.gh === undefined) return named;
  const run = childProcess.spawnSync(
    programs.gh,
    ["auth", "token", "--hostname", host],
    {
      cwd,
      env: personEnv(env),
      encoding: "utf8",
      timeout: GH_MS,
      maxBuffer: 1 << 16,
      shell: false,
      windowsHide: true,
    },
  );
  const token = run.status === 0 ? run.stdout.trim() : "";
  if (TOKEN.test(token)) return token;
  say(
    `gh gave no token for ${host} (${ghFailure(run)}); the forge is asked without one`,
  );
  return undefined;
}
