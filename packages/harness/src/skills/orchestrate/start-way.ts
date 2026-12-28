#!/usr/bin/env bun
/**
 * How agreed work starts in a repository, decided from what the session can
 * read: the Hub's greeting and the repository's dispatch identity.
 *
 *   bun start-way.ts --repo <owner/name> [--identity <identity>]
 *
 * With `JIG_HUB_URL` set, the script greets that Hub as `jig hub hello` does
 * (with `JIG_HUB_TOKEN`) and asks it for the repositories the token may see;
 * without it no Hub is asked. `--identity` is the repository's
 * `dispatch.identity` when one is configured.
 *
 * Prints one JSON object whose `way` is:
 *   - `hub`: the Hub names the repository; a person starts the work with the
 *     Hub's Dispatch;
 *   - `dispatcher`: no Hub is set up and a dispatch identity is configured;
 *     work starts by assigning it to that identity;
 *   - `none`: neither; file the work and ask the person how to start it;
 *   - `unclear`: what was read does not settle it (`reason`); file the work
 *     and ask the person how to start it. A Hub that does not name the
 *     repository is such a case: its list is what the token may see, not all
 *     that the Hub manages.
 *
 * Exit 0 decided (any `way`); 2 usage.
 */
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { connectHub } from "../../hub/client.ts";

/** The ways agreed work can start, as `start-way` names them. */
export type StartWay =
  | { way: "hub" }
  | { way: "dispatcher"; identity: string }
  | { way: "none" }
  | { way: "unclear"; reason: string };

const USAGE =
  "usage: bun start-way.ts --repo <owner/name> [--identity <identity>]";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The way work starts in `repo`, given the Hub's answer to a greeting
 * (undefined when no Hub is set up) and the configured dispatch identity.
 */
export function startWay(
  repo: string,
  reply: unknown,
  identity: string | undefined,
): StartWay {
  if (reply === undefined)
    return identity === undefined || identity.trim() === ""
      ? { way: "none" }
      : { way: "dispatcher", identity: identity.trim() };
  if (!isRecord(reply) || reply.kind !== "viewer.hello") {
    const code =
      isRecord(reply) && reply.kind === "error" && isRecord(reply.payload)
        ? reply.payload.code
        : undefined;
    return {
      way: "unclear",
      reason:
        typeof code === "string"
          ? `the Hub answered the greeting with an error (${code})`
          : "the Hub's answer is not a greeting",
    };
  }
  const payload = isRecord(reply.payload) ? reply.payload : {};
  const repositories = payload.repositories;
  if (!Array.isArray(repositories))
    return {
      way: "unclear",
      reason: "the Hub does not say which repositories the token may see",
    };
  const wanted = repo.toLowerCase();
  if (
    !repositories.some(
      (name) => typeof name === "string" && name.toLowerCase() === wanted,
    )
  )
    return {
      way: "unclear",
      reason:
        "the Hub does not name this repository to the token, and the token may not see every repository the Hub manages",
    };
  return { way: "hub" };
}

function parse(
  argv: string[],
): { repo: string; identity: string | undefined } | undefined {
  let repo: string | undefined;
  let identity: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) return undefined;
    if (argv[i] === "--repo" && repo === undefined) repo = value;
    else if (argv[i] === "--identity" && identity === undefined)
      identity = value;
    else return undefined;
  }
  if (repo === undefined || !REPO.test(repo)) return undefined;
  return { repo, identity };
}

/** The Hub's answer to a greeting, or undefined when no Hub is set up. */
export async function greet(env: NodeJS.ProcessEnv): Promise<unknown> {
  if ((env.JIG_HUB_URL ?? "") === "") return undefined;
  const connection = connectHub(env, new AbortController().signal);
  if ("error" in connection) return connection.error;
  const hello = await connection.client.hello({ repositories: true });
  return hello.ok ? hello.reply : hello.error;
}

async function main(argv: string[]): Promise<number> {
  const args = parse(argv);
  if (args === undefined) {
    console.error(USAGE);
    return 2;
  }
  const reply = await greet(process.env);
  console.log(JSON.stringify(startWay(args.repo, reply, args.identity)));
  return 0;
}

export { main };

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
