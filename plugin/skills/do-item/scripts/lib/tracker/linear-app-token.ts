/**
 * A Linear application's client-credentials token, obtained once for the
 * host and shared by every process on it.
 *
 * The token is asked for with OAuth's `client_credentials` grant
 * (`POST https://api.linear.app/oauth/token`, scope `read`) and lasts about
 * 30 days; Linear gives no refresh token. It is kept in a cache file under
 * `$JIG_HOME/linear-app/`, one per application (named by a digest of its
 * client-id reference), in a directory only the host user can enter and a
 * file only it can read, written whole (a temporary file renamed into
 * place). The file holds the token, when it was obtained and when it
 * expires, the application's ledger key and the teams the application was
 * found to see; never the client id or secret.
 *
 * A new token is obtained before the cached one expires: once less than
 * `renewalMarginMs` of its lifetime remains (a day, or a tenth of the
 * lifetime when that is shorter), and when Linear refused the cached one.
 * Obtaining happens under the machine-local lock (`shared/file-lock.ts`),
 * reading the cache again once the lock is held, so processes that need a
 * token at once obtain it once.
 *
 * The token request is an outbound call: bounded by `TOKEN_TIMEOUT_MS`,
 * recorded in the outbound ledger under the application's credential as
 * `LinearAppToken`, and failing as one of the closed failure classes
 * (`shared/outbound/failure.ts`). The client id and secret are resolved only
 * when a token must be obtained. A process whose request failed answers
 * with that failure for `FAILURE_HOLD_MS` before it asks again.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { jigHome } from "../../../../../shared/config-layers.ts";
import { rememberSecret } from "../../../../../shared/credentials.ts";
import { swallow } from "../../../../../shared/errors.ts";
import { withFileLock } from "../../../../../shared/file-lock.ts";
import { isRecord } from "../../../../../shared/guards.ts";
import { credentialKey } from "../../../../../shared/outbound/budget.ts";
import {
  type OutboundFailure,
  outboundFailure,
  statusClass,
} from "../../../../../shared/outbound/failure.ts";
import type { CallRecord } from "../../../../../shared/outbound/ledger.ts";
import {
  type Attempt,
  recordAttempt,
} from "../../../../../shared/outbound/record-attempt.ts";
import { failed, ok, type Outcome } from "../../../../../shared/outcome.ts";
import { currentMs } from "../../../../../shared/time.ts";
import type { LinearAllowances } from "./linear-transport.ts";
import type { LinearAppSettings } from "./linear-settings.ts";

export const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
/** The longest a token request may take. */
export const TOKEN_TIMEOUT_MS = 15_000;
/** The ledger's operation name for a token request. */
export const TOKEN_OPERATION = "LinearAppToken";
/** An application's own hourly allowances: requests, and complexity points. */
export const APP_ALLOWANCES: LinearAllowances = {
  requests: 5_000,
  points: 2_000_000,
};
const DAY_MS = 86_400_000;
/** How long a team's visibility record stands before it is checked again. */
export const TEAM_RECHECK_MS = DAY_MS;
/** The longest a process waits for another to finish obtaining a token. */
const LOCK_WAIT_MS = TOKEN_TIMEOUT_MS + 5_000;
/** How long a process answers with a failed token request's failure before it asks again. */
export const FAILURE_HOLD_MS = 5 * 60_000;

/** How long before expiry a token is replaced: a day, or a tenth of its lifetime when shorter. */
export function renewalMarginMs(lifetimeMs: number): number {
  return Math.min(DAY_MS, Math.max(0, lifetimeMs) / 10);
}

/** A token the application holds, and the ledger key its calls go under. */
export interface AppToken {
  readonly token: string;
  readonly credential: string;
  readonly obtainedAt: number;
  readonly expiresAt: number;
}

/** Whether a team was visible to the application when last checked. */
export interface TeamRecord {
  readonly visible: boolean;
  readonly checkedAt: number;
}

interface CacheFile {
  readonly token: AppToken | null;
  readonly teams: Readonly<Record<string, TeamRecord>>;
}

/** What a team record's write changed. */
export type TeamChange = "new" | "changed" | "same";

/** The application's token and team records, as the routed transport uses them. */
export interface AppTokenSource {
  /** A usable token: the held one while fresh, else a new one. `refused` names a token Linear refused, which is never handed out again. */
  token(refused?: string): Promise<Outcome<AppToken, OutboundFailure["code"]>>;
  /** The team's record; `null` when there is none. */
  team(key: string): TeamRecord | null;
  /** Record whether the team is visible, and what that changed. */
  recordTeam(key: string, visible: boolean): Promise<TeamChange>;
}

/** Resolves a credential reference to its value. */
export type ReferenceResolver = (
  reference: string,
) => Promise<Outcome<string, string>>;

export interface AppTokenOptions {
  readonly settings: LinearAppSettings;
  /** The directory the cache files live in (`appTokenDir`). */
  readonly dir: string;
  readonly resolve: ReferenceResolver;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  /** Where the token request is recorded; the outbound ledger when absent. */
  readonly record?: (event: CallRecord) => void;
}

/** The directory the application caches live in: `$JIG_HOME/linear-app`. */
export function appTokenDir(env: Record<string, string | undefined>): string {
  return join(jigHome(env), "linear-app");
}

/** The cache file of the application whose client id `settings` names. */
export function appCacheFile(dir: string, settings: LinearAppSettings): string {
  const digest = createHash("sha256")
    .update(settings.clientId)
    .digest("hex")
    .slice(0, 16);
  return join(dir, `${digest}.json`);
}

/** The ledger key an application's calls go under, from its client id: one for every token it is given. */
export function appCredential(clientId: string): string {
  return credentialKey("linear", `app:${clientId}`);
}

const num = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

function tokenOf(raw: unknown): AppToken | null {
  if (!isRecord(raw)) return null;
  const { token, credential, obtainedAt, expiresAt } = raw;
  if (typeof token !== "string" || token === "") return null;
  if (typeof credential !== "string" || !num(obtainedAt) || !num(expiresAt))
    return null;
  rememberSecret(token);
  return { token, credential, obtainedAt, expiresAt };
}

function teamsOf(raw: unknown): Record<string, TeamRecord> {
  const teams: Record<string, TeamRecord> = {};
  if (!isRecord(raw)) return teams;
  for (const [key, entry] of Object.entries(raw))
    if (
      isRecord(entry) &&
      typeof entry.visible === "boolean" &&
      num(entry.checkedAt)
    )
      teams[key] = { visible: entry.visible, checkedAt: entry.checkedAt };
  return teams;
}

/** The cache as the file holds it; empty when there is none or it does not read. */
function readCache(file: string): CacheFile {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    swallow(error, "a missing or unreadable cache holds no token");
    return { token: null, teams: {} };
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw.version !== 1) return { token: null, teams: {} };
    return { token: tokenOf(raw.token), teams: teamsOf(raw.teams) };
  } catch (error) {
    swallow(error, "a damaged cache holds no token");
    return { token: null, teams: {} };
  }
}

/** Write the cache whole: a private temporary file renamed into place, readable by the host user alone. */
function writeCache(file: string, dir: string, cache: CacheFile): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, ...cache })}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Write the cache, or leave it as it was: a cache that cannot be written only means the next process asks for its own token. */
function saveCache(file: string, dir: string, cache: CacheFile): void {
  try {
    writeCache(file, dir, cache);
  } catch (error) {
    swallow(error, "an unwritten cache costs the next process a token request");
  }
}

/** The ledger keys of the applications whose tokens are cached in `dir`, for a report to name them. */
export function cachedAppCredentials(dir: string): Set<string> {
  const keys = new Set<string>();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^[0-9a-f]{16}\.json$/.test(f));
  } catch (error) {
    swallow(error, "a host with no cache holds no application's token");
    return keys;
  }
  for (const file of files) {
    const token = readCache(join(dir, file)).token;
    if (token !== null) keys.add(token.credential);
  }
  return keys;
}

/** Whether `token` may still be used at `now`: more than the renewal margin of its lifetime is left. */
export function fresh(token: AppToken, now: number): boolean {
  return (
    token.expiresAt - now > renewalMarginMs(token.expiresAt - token.obtainedAt)
  );
}

/** The class a refused token request falls in: OAuth's client errors are a refused credential. */
function tokenRefusalClass(
  status: number,
  body: unknown,
): OutboundFailure["code"] {
  const error = isRecord(body) ? body.error : undefined;
  if (
    error === "invalid_client" ||
    error === "unauthorized_client" ||
    error === "invalid_grant"
  )
    return "unauthorized";
  return statusClass(status) ?? "invalid";
}

/** A token answer's token and lifetime, or why it does not read. */
function grantOf(
  body: unknown,
): { accessToken: string; lifetimeMs: number } | null {
  if (!isRecord(body)) return null;
  const { access_token: accessToken, expires_in: expiresIn } = body;
  if (typeof accessToken !== "string" || accessToken.trim() === "") return null;
  if (!num(expiresIn) || expiresIn <= 0) return null;
  return { accessToken, lifetimeMs: expiresIn * 1000 };
}

const tokenFailure = (
  code: OutboundFailure["code"],
  reason: string,
  extra: { sent?: boolean } = {},
) => ({
  ok: false as const,
  failure: outboundFailure(code, `Linear's token request: ${reason}`, extra),
});

/** Send the token request: the answer read as a token, or its failure. */
async function requestToken(
  fetchImpl: typeof fetch,
  form: URLSearchParams,
): Promise<
  Outcome<{ accessToken: string; lifetimeMs: number }, OutboundFailure["code"]>
> {
  let res: Response;
  try {
    res = await fetchImpl(LINEAR_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    return tokenFailure("unreachable", `no answer (${said})`, { sent: true });
  }
  let body: unknown = null;
  try {
    body = JSON.parse(await res.text());
  } catch (error) {
    swallow(error, "an answer that is not JSON is read by its status");
  }
  if (!res.ok)
    return tokenFailure(
      tokenRefusalClass(res.status, body),
      `HTTP ${res.status}${isRecord(body) && typeof body.error === "string" ? ` (${body.error})` : ""}`,
    );
  const grant = grantOf(body);
  return grant === null
    ? tokenFailure("invalid", "the answer holds no access token and lifetime")
    : ok(grant);
}

/** Resolve the application's client id and secret; a failure is a credential the host could not give. */
async function resolveClient(
  settings: LinearAppSettings,
  resolve: ReferenceResolver,
): Promise<
  Outcome<{ clientId: string; clientSecret: string }, OutboundFailure["code"]>
> {
  const id = await resolve(settings.clientId);
  if (!id.ok)
    return tokenFailure(
      "unauthorized",
      `the client id could not be resolved: ${id.failure.reason}`,
    );
  const secret = await resolve(settings.clientSecret);
  if (!secret.ok)
    return tokenFailure(
      "unauthorized",
      `the client secret could not be resolved: ${secret.failure.reason}`,
    );
  rememberSecret(secret.value);
  return ok({ clientId: id.value, clientSecret: secret.value });
}

/** Obtain a new token: resolve the client, ask Linear, record the call. */
async function obtain(
  options: AppTokenOptions,
): Promise<Outcome<AppToken, OutboundFailure["code"]>> {
  const client = await resolveClient(options.settings, options.resolve);
  if (!client.ok) return client;
  const credential = appCredential(client.value.clientId);
  const observation: Attempt = {
    system: "linear",
    credential,
    operation: TOKEN_OPERATION,
    requests: 1,
    cost: null,
    unit: "points",
    estimated: false,
  };
  const clock = options.clock ?? currentMs;
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: client.value.clientId,
    client_secret: client.value.clientSecret,
    scope: "read",
  });
  const answer = await recordAttempt(
    observation,
    () => requestToken(options.fetchImpl ?? fetch, form),
    (a) => (a.ok ? null : a.failure.code),
    options.record,
  );
  if (!answer.ok) return answer;
  rememberSecret(answer.value.accessToken);
  const obtainedAt = clock();
  return ok({
    token: answer.value.accessToken,
    credential,
    obtainedAt,
    expiresAt: obtainedAt + answer.value.lifetimeMs,
  });
}

/** The token-holding source for one application, backed by its cache file. */
export function appTokenSource(options: AppTokenOptions): AppTokenSource {
  const file = appCacheFile(options.dir, options.settings);
  const clock = options.clock ?? currentMs;
  const lock = { root: options.dir, name: "linear-app", waitMs: LOCK_WAIT_MS };
  let held: AppToken | null = null;
  // A failed request is not repeated for every call of the process.
  let lastFailure: {
    at: number;
    outcome: { ok: false; failure: OutboundFailure };
  } | null = null;
  let pending: Promise<Outcome<AppToken, OutboundFailure["code"]>> | null =
    null;
  const usable = (t: AppToken | null, refused?: string): t is AppToken =>
    t !== null && t.token !== refused && fresh(t, clock());

  /** Under the lock: the cache's token if another process renewed it, else a new one written to the cache. */
  async function renew(refused?: string) {
    const locked = await withFileLock(
      file,
      async () => {
        const cache = readCache(file);
        if (usable(cache.token, refused)) return ok(cache.token);
        const got = await obtain(options);
        if (got.ok)
          saveCache(file, options.dir, { ...cache, token: got.value });
        return got;
      },
      lock,
    );
    if (locked !== null) return locked.value;
    const after = readCache(file).token;
    return usable(after, refused)
      ? ok(after)
      : failed(
          "local-contention",
          "another process held the Linear application's token lock past its wait",
        );
  }

  return {
    async token(refused) {
      if (usable(held, refused)) return ok(held);
      const cached = readCache(file).token;
      if (usable(cached, refused)) {
        held = cached;
        return ok(cached);
      }
      if (lastFailure !== null && clock() - lastFailure.at < FAILURE_HOLD_MS)
        return lastFailure.outcome;
      pending ??= renew(refused).finally(() => {
        pending = null;
      });
      const got = await pending;
      if (got.ok) held = got.value;
      lastFailure = got.ok ? null : { at: clock(), outcome: got };
      return got;
    },
    team(key) {
      return readCache(file).teams[key] ?? null;
    },
    async recordTeam(key, visible) {
      const known = readCache(file).teams[key];
      const change: TeamChange =
        known === undefined
          ? "new"
          : known.visible === visible
            ? "same"
            : "changed";
      await withFileLock(
        file,
        async () => {
          const cache = readCache(file);
          saveCache(file, options.dir, {
            ...cache,
            teams: { ...cache.teams, [key]: { visible, checkedAt: clock() } },
          });
        },
        lock,
      );
      return change;
    },
  };
}
