// Scope: reading a forge to learn whether a repository is managed: a small
// port, and its GitHub REST adapter. Every read is bounded in size and time,
// follows no redirect, sends the credential only to the address the
// installation record names, and is tried once more only when no answer came.
import childProcess from "node:child_process";
import { type Environment, personEnv } from "./agent-env.ts";
import type { InstallationRecord } from "./record.ts";
import { errorName } from "./refusal.ts";

export type Answer =
  | {
      readonly status: number;
      readonly header: (name: string) => string;
      /** The answer's JSON; undefined when it is none, or too large. */
      readonly body: unknown;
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

function jsonIn(bytes: Buffer | undefined): unknown {
  if (bytes === undefined) return undefined;
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    return error instanceof SyntaxError ? undefined : null;
  }
}

async function readOnce(
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<Answer> {
  try {
    const response = await fetch(url, {
      headers,
      signal,
      redirect: "manual",
      // An environment variable can turn certificate checks off; not here.
      tls: { rejectUnauthorized: true },
    });
    return {
      status: response.status,
      header: (name) => response.headers.get(name) ?? "",
      body: jsonIn(await bounded(response)),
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
  return {
    get: async (path) => {
      const url = `${apiBase.replace(/\/+$/, "")}${path}`;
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

/** The person's own token for `host`: from the environment, or from the recorded gh. */
export function forgeToken(
  host: string,
  programs: InstallationRecord["programs"],
  cwd: string,
  env: Environment,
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
  return TOKEN.test(token) ? token : undefined;
}
