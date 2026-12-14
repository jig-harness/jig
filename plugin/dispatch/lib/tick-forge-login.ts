import { realpathSync } from "node:fs";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { isGithubLogin } from "../../shared/forge-logins.ts";
import { ghRepoEnvFor } from "../../shared/gh-repo-env.ts";
import { credentialKey } from "../../shared/outbound/budget.ts";
import {
  githubHost,
  githubToken,
} from "../../shared/outbound/github-credential.ts";
import { ghRunScope } from "../../shared/outbound/github-scope.ts";
import { run } from "../../shared/proc.ts";
import { currentMs } from "../../shared/time.ts";
import { readGitHubRepositoryLogin } from "../../shared/trusted-authors.ts";
import { resolveLogin } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { pickupReads, TICK_FORGE_LOGIN_KEY } from "./pickup-reads.ts";

/**
 * How long a kept login answers for its credential. An account can be renamed
 * under an unchanged token, and the login decides whose comments are trusted.
 */
const LOGIN_LIFETIME_MS = 3_600_000;

/**
 * Ask the same client which stored token it would use. In particular a
 * wrapper can route by the literal origin even when gh has a different default
 * repository. The token stays in memory and becomes a local fingerprint.
 */
async function loginSlot(
  timeoutSec: number | undefined,
  signal: AbortSignal | undefined,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  if (signal?.aborted) return null;
  try {
    const program = Bun.which("gh");
    if (program === null) return null;
    const executable = realpathSync(program);
    const explicit = githubToken();
    const scope = ghRunScope(["api", "user"], env);
    let token = explicit;
    if (token === null) {
      const read = await run([program, "auth", "token", "--no-refresh"], {
        env,
        timeoutSec: Math.min(timeoutSec ?? 1, 1),
        maxBufferBytes: 4096,
        ...(signal === undefined ? {} : { signal }),
      });
      if (read.code !== 0 || signal?.aborted) return null;
      token = read.stdout.trim();
      if (token === "") return null;
    }
    return credentialKey(
      "tick-forge",
      JSON.stringify([executable, githubHost(), scope, token]),
    );
  } catch (error) {
    swallow(error, "an ambiguous forge credential permits only a direct read");
    return null;
  }
}

/** Whether a login read at this time may still answer; a time ahead of the clock may not. */
function isFresh(readAtMs: unknown): boolean {
  if (typeof readAtMs !== "number") return false;
  const age = currentMs() - readAtMs;
  return age >= 0 && age < LOGIN_LIFETIME_MS;
}

/**
 * Keep the tick's successful login locally, for a bounded time, for the active
 * credential and route. Naming `repo` routes the read the way a call about
 * that repository is routed.
 */
export async function tickForgeLogin(
  timeoutSec?: number,
  signal?: AbortSignal,
  repo?: string,
): Promise<string | null> {
  const env = repo === undefined ? process.env : ghRepoEnvFor(repo);
  const readLogin = () =>
    repo === undefined
      ? resolveLogin(timeoutSec, signal)
      : readGitHubRepositoryLogin(repo, {
          ...(timeoutSec === undefined ? {} : { timeoutSec }),
          ...(signal === undefined ? {} : { signal }),
        });
  const slot = await loginSlot(timeoutSec, signal, env);
  if (slot === null) return readLogin();
  const held = pickupReads.get<unknown>(TICK_FORGE_LOGIN_KEY);
  if (
    isMapping(held) &&
    held.slot === slot &&
    isFresh(held.readAtMs) &&
    isGithubLogin(held.login, { bot: true, legacy: true })
  )
    return held.login;

  const readAtMs = currentMs();
  const login = await readLogin();
  if (login === null || signal?.aborted) return login;
  // The login is kept only while the same credential still answers; one
  // read while the credential changed, or could not be identified again,
  // serves this tick alone, as a read without the cache would.
  if ((await loginSlot(timeoutSec, signal, env)) === slot)
    pickupReads.set(TICK_FORGE_LOGIN_KEY, { slot, login, readAtMs });
  return login;
}
