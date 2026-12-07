import { realpathSync } from "node:fs";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { isGithubLogin } from "../../shared/forge-logins.ts";
import { credentialKey } from "../../shared/outbound/budget.ts";
import {
  githubHost,
  githubToken,
} from "../../shared/outbound/github-credential.ts";
import { ghRunScope } from "../../shared/outbound/github-scope.ts";
import { run } from "../../shared/proc.ts";
import { resolveLogin } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { pickupReads, TICK_FORGE_LOGIN_KEY } from "./pickup-reads.ts";

/**
 * Ask the same client which stored token it would use. In particular a
 * wrapper can route by the literal origin even when gh has a different default
 * repository. The token stays in memory and becomes a local fingerprint.
 */
async function loginSlot(
  timeoutSec: number | undefined,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (signal?.aborted) return null;
  try {
    const program = Bun.which("gh");
    if (program === null) return null;
    const executable = realpathSync(program);
    const explicit = githubToken();
    const scope = ghRunScope(["api", "user"], process.env);
    let token = explicit;
    if (token === null) {
      if (scope === null) return null;
      const read = await run([program, "auth", "token", "--no-refresh"], {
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

/** Keep the tick's successful login locally for the active credential and route. */
export async function tickForgeLogin(
  timeoutSec?: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const slot = await loginSlot(timeoutSec, signal);
  if (slot === null) return resolveLogin(timeoutSec, signal);
  const held = pickupReads.get<unknown>(TICK_FORGE_LOGIN_KEY);
  if (
    isMapping(held) &&
    held.slot === slot &&
    isGithubLogin(held.login, { bot: true, legacy: true })
  )
    return held.login;

  const login = await resolveLogin(timeoutSec, signal);
  if (login === null || signal?.aborted) return login;
  // The login is kept only while the same credential still answers; one
  // read while the credential changed, or could not be identified again,
  // serves this tick alone, as a read without the cache would.
  if ((await loginSlot(timeoutSec, signal)) === slot)
    pickupReads.set(TICK_FORGE_LOGIN_KEY, { slot, login });
  return login;
}
