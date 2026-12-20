// Scope: host-side GitHub App installation token renewal. Signs an RS256 App
// JWT with a key kept outside the Hub's account, requests a fresh installation
// token from api.github.com (no redirects, TLS verified, bounded body and
// deadline), atomically writes every configured token file with mode 0600 and
// the Hub service account as owner, and raises a named alarm with the current
// token's expiry time whenever renewal fails.
import { type KeyObject, sign } from "node:crypto";
import { Refusal } from "./failure.ts";
import {
  readAppPrivateKey,
  type TokenRenewalConfig,
} from "./token-renewal-config.ts";
import {
  clearAlarmFile,
  type FileOps,
  readRenewalState,
  type TokenRenewalState,
  writeAlarmFile,
  writeAtomicPrivateFile,
  writeRenewalState,
} from "./token-renewal-files.ts";

/** Named alarm emitted whenever a scheduled or manual token renewal fails. */
export const GITHUB_TOKEN_RENEWAL_ALARM =
  "github-installation-token-renewal-failed";

const GITHUB_API_ORIGIN = "https://api.github.com";
const JWT_BACKDATE_SEC = 60;
const JWT_LIFETIME_SEC = 540;
const MAX_REPLY_BYTES = 64 * 1024;
const TRANSIENT_RETRY_MS = 250;
const ALARM_COMMAND_TIMEOUT_MS = 10_000;
const PRINTABLE = /^[\x21-\x7e]{1,4096}$/;

export type TokenRenewalFailureCode =
  | "insecure-secret-file"
  | "invalid-private-key"
  | "app-access-denied"
  | "installation-not-found"
  | "github-rate-limited"
  | "github-server-fault"
  | "github-unreachable"
  | "invalid-reply"
  | "token-already-expired"
  | "token-write-failed";

export interface TokenRenewalAlarm {
  readonly level: "error";
  readonly event: "hub.github-token-renewal-alarm";
  readonly alarm: typeof GITHUB_TOKEN_RENEWAL_ALARM;
  readonly reason: TokenRenewalFailureCode;
  readonly httpStatus?: number;
  readonly currentTokenEndsAt: string | null;
  readonly secondsRemaining: number | null;
  readonly expired: boolean;
  readonly consecutiveFailures: number;
  readonly at: string;
  readonly alarmCommandFailed?: true;
}

export interface TokenRenewalRecovery {
  readonly level: "info";
  readonly event: "hub.github-token-renewal-recovered";
  readonly alarm: typeof GITHUB_TOKEN_RENEWAL_ALARM;
  readonly expiresAt: string;
  readonly previousFailures: number;
  readonly at: string;
}

export type TokenRenewalOutcome =
  | {
      readonly ok: true;
      readonly expiresAt: string;
      readonly expiresAtMs: number;
      readonly files: number;
      readonly recovered: boolean;
      readonly recovery?: TokenRenewalRecovery;
    }
  | {
      readonly ok: false;
      readonly alarm: TokenRenewalAlarm;
    };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface TokenRenewalDeps {
  readonly fetch?: FetchLike;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fileOps?: FileOps;
  readonly runAlarmCommand?: (
    command: readonly string[],
    payload: string,
  ) => boolean;
  readonly onEvent?: (event: TokenRenewalAlarm | TokenRenewalRecovery) => void;
}

type MintResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly expiresAt: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly reason: TokenRenewalFailureCode;
      readonly httpStatus?: number;
      readonly transient: boolean;
    };

function base64UrlJson(value: object): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Mint a short-lived RS256 JSON Web Token for authenticating as a GitHub App. */
export function createAppJwt(
  appId: string,
  privateKey: KeyObject,
  nowMs: number,
): string {
  const nowSec = Math.floor(nowMs / 1_000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const payload = base64UrlJson({
    iat: nowSec - JWT_BACKDATE_SEC,
    exp: nowSec + JWT_LIFETIME_SEC,
    iss: appId,
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(signingInput, "utf8"),
    privateKey,
  ).toString("base64url");
  return `${signingInput}.${signature}`;
}

function classifyHttpStatus(response: Response): MintResult {
  const { status, headers } = response;
  if (
    status === 429 ||
    (status === 403 &&
      (headers.has("retry-after") ||
        headers.get("x-ratelimit-remaining") === "0"))
  )
    return {
      ok: false,
      reason: "github-rate-limited",
      httpStatus: status,
      transient: false,
    };
  if (status === 404)
    return {
      ok: false,
      reason: "installation-not-found",
      httpStatus: status,
      transient: false,
    };
  if (status === 401 || status === 403 || status === 422)
    return {
      ok: false,
      reason: "app-access-denied",
      httpStatus: status,
      transient: false,
    };
  if (status >= 500)
    return {
      ok: false,
      reason: "github-server-fault",
      httpStatus: status,
      transient: true,
    };
  return {
    ok: false,
    reason: "invalid-reply",
    httpStatus: status,
    transient: false,
  };
}

async function readBoundedText(
  response: Response,
): Promise<string | undefined> {
  if (response.body === null) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_REPLY_BYTES) return undefined;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function parseTokenReply(text: string, nowMs: number): MintResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: "invalid-reply",
      httpStatus: 201,
      transient: false,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return {
      ok: false,
      reason: "invalid-reply",
      httpStatus: 201,
      transient: false,
    };
  const { token, expires_at: expiresAtRaw } = parsed as Record<string, unknown>;
  if (
    typeof token !== "string" ||
    !PRINTABLE.test(token) ||
    typeof expiresAtRaw !== "string"
  )
    return {
      ok: false,
      reason: "invalid-reply",
      httpStatus: 201,
      transient: false,
    };
  let instant: Temporal.Instant;
  try {
    instant = Temporal.Instant.from(expiresAtRaw);
  } catch {
    return {
      ok: false,
      reason: "invalid-reply",
      httpStatus: 201,
      transient: false,
    };
  }
  const expiresAtMs = instant.epochMilliseconds;
  if (expiresAtMs <= nowMs)
    return {
      ok: false,
      reason: "token-already-expired",
      httpStatus: 201,
      transient: false,
    };
  return { ok: true, token, expiresAt: instant.toString(), expiresAtMs };
}

function requestBody(config: TokenRenewalConfig): string {
  const payload: Record<string, unknown> = {};
  if (config.repositories !== undefined)
    payload.repositories = config.repositories;
  if (config.permissions !== undefined)
    payload.permissions = config.permissions;
  return JSON.stringify(payload);
}

async function mintOnce(
  config: TokenRenewalConfig,
  jwt: string,
  fetchFn: FetchLike,
  nowMs: () => number,
): Promise<MintResult> {
  const url = `${GITHUB_API_ORIGIN}/app/installations/${config.installationId}/access_tokens`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
        "User-Agent": "jig-hub",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: requestBody(config),
      redirect: "manual",
      tls: { rejectUnauthorized: true },
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    } as RequestInit);
  } catch {
    return { ok: false, reason: "github-unreachable", transient: true };
  }
  if (response.status !== 201) {
    await response.body?.cancel();
    return classifyHttpStatus(response);
  }
  let text: string | undefined;
  try {
    text = await readBoundedText(response);
  } catch {
    return { ok: false, reason: "github-unreachable", transient: true };
  }
  if (text === undefined)
    return {
      ok: false,
      reason: "invalid-reply",
      httpStatus: 201,
      transient: false,
    };
  return parseTokenReply(text, nowMs());
}

function defaultRunAlarmCommand(
  command: readonly string[],
  payload: string,
): { readonly ok: boolean; readonly cause?: unknown } {
  try {
    const result = Bun.spawnSync([...command], {
      stdin: Buffer.from(payload, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: ALARM_COMMAND_TIMEOUT_MS,
    });
    return { ok: result.exitCode === 0 && result.signalCode === null };
  } catch (cause) {
    return { ok: false, cause };
  }
}

function buildFailureAlarm(
  prior: TokenRenewalState | undefined,
  reason: TokenRenewalFailureCode,
  httpStatus: number | undefined,
  nowMs: number,
): { readonly alarm: TokenRenewalAlarm; readonly state: TokenRenewalState } {
  const at = Temporal.Instant.fromEpochMilliseconds(nowMs).toString();
  const currentTokenEndsAt = prior?.expiresAt ?? null;
  const expiresAtMs = prior?.expiresAtMs ?? null;
  const secondsRemaining =
    expiresAtMs === null ? null : Math.floor((expiresAtMs - nowMs) / 1_000);
  const expired = expiresAtMs === null || nowMs >= expiresAtMs;
  const consecutiveFailures = (prior?.consecutiveFailures ?? 0) + 1;
  const alarm: TokenRenewalAlarm = {
    level: "error",
    event: "hub.github-token-renewal-alarm",
    alarm: GITHUB_TOKEN_RENEWAL_ALARM,
    reason,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    currentTokenEndsAt,
    secondsRemaining,
    expired,
    consecutiveFailures,
    at,
  };
  const state: TokenRenewalState = {
    version: 1,
    expiresAt: currentTokenEndsAt,
    expiresAtMs,
    renewedAt: prior?.renewedAt ?? null,
    consecutiveFailures,
    alarmActive: true,
    lastFailureAt: at,
    lastFailureCode: reason,
  };
  return { alarm, state };
}

function bestEffortWrite(action: () => void): void {
  try {
    action();
  } catch {
    // State or alarm file write failures must never suppress alerting.
  }
}

function dispatchAlarmCommand(
  config: TokenRenewalConfig,
  alarm: TokenRenewalAlarm,
  deps: TokenRenewalDeps,
): TokenRenewalAlarm {
  if (config.alarmCommand === undefined) return alarm;
  const payload = `${JSON.stringify(alarm)}\n`;
  const ok = deps.runAlarmCommand
    ? deps.runAlarmCommand(config.alarmCommand, payload)
    : defaultRunAlarmCommand(config.alarmCommand, payload).ok;
  if (ok) return alarm;
  const updated: TokenRenewalAlarm = { ...alarm, alarmCommandFailed: true };
  if (config.alarmFile !== undefined) {
    const file = config.alarmFile;
    bestEffortWrite(() => writeAlarmFile(file, updated));
  }
  return updated;
}

function emitFailureAlarm(
  config: TokenRenewalConfig,
  prior: TokenRenewalState | undefined,
  reason: TokenRenewalFailureCode,
  httpStatus: number | undefined,
  nowMs: number,
  deps: TokenRenewalDeps,
): TokenRenewalOutcome {
  const { alarm: baseAlarm, state } = buildFailureAlarm(
    prior,
    reason,
    httpStatus,
    nowMs,
  );
  bestEffortWrite(() => writeRenewalState(config.stateFile, state));
  if (config.alarmFile !== undefined) {
    const file = config.alarmFile;
    bestEffortWrite(() => writeAlarmFile(file, baseAlarm));
  }
  const alarm = dispatchAlarmCommand(config, baseAlarm, deps);
  deps.onEvent?.(alarm);
  return { ok: false, alarm };
}

function loadPrivateKey(
  file: string,
):
  | { readonly ok: true; readonly key: KeyObject }
  | { readonly ok: false; readonly reason: TokenRenewalFailureCode } {
  try {
    return { ok: true, key: readAppPrivateKey(file) };
  } catch (error) {
    const reason: TokenRenewalFailureCode =
      error instanceof Refusal && error.code === "insecure-secret-file"
        ? "insecure-secret-file"
        : "invalid-private-key";
    return { ok: false, reason };
  }
}

async function mintWithRetry(
  config: TokenRenewalConfig,
  jwt: string,
  fetchFn: FetchLike,
  nowMs: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<MintResult> {
  const first = await mintOnce(config, jwt, fetchFn, nowMs);
  if (first.ok || !first.transient) return first;
  await sleep(TRANSIENT_RETRY_MS);
  return mintOnce(config, jwt, fetchFn, nowMs);
}

function writeAllTokenFiles(
  config: TokenRenewalConfig,
  token: string,
  fileOps: FileOps | undefined,
): { readonly ok: boolean; readonly cause?: unknown } {
  const writeOptions = {
    ...(config.tokenOwner === undefined ? {} : { owner: config.tokenOwner }),
    ...(fileOps === undefined ? {} : { ops: fileOps }),
  };
  try {
    for (const file of config.tokenFiles)
      writeAtomicPrivateFile(file, `${token}\n`, writeOptions);
    return { ok: true };
  } catch (cause) {
    return { ok: false, cause };
  }
}

function recordRenewalSuccess(
  config: TokenRenewalConfig,
  prior: TokenRenewalState | undefined,
  minted: Extract<MintResult, { readonly ok: true }>,
  nowMs: number,
  deps: TokenRenewalDeps,
): TokenRenewalOutcome {
  const at = Temporal.Instant.fromEpochMilliseconds(nowMs).toString();
  writeRenewalState(config.stateFile, {
    version: 1,
    expiresAt: minted.expiresAt,
    expiresAtMs: minted.expiresAtMs,
    renewedAt: at,
    consecutiveFailures: 0,
    alarmActive: false,
  });
  if (config.alarmFile !== undefined) clearAlarmFile(config.alarmFile);

  const recovered = prior?.alarmActive === true;
  let recovery: TokenRenewalRecovery | undefined;
  if (recovered) {
    recovery = {
      level: "info",
      event: "hub.github-token-renewal-recovered",
      alarm: GITHUB_TOKEN_RENEWAL_ALARM,
      expiresAt: minted.expiresAt,
      previousFailures: prior.consecutiveFailures,
      at,
    };
    deps.onEvent?.(recovery);
  }
  return {
    ok: true,
    expiresAt: minted.expiresAt,
    expiresAtMs: minted.expiresAtMs,
    files: config.tokenFiles.length,
    recovered,
    ...(recovery === undefined ? {} : { recovery }),
  };
}

/** Mint a fresh GitHub App installation token and atomically replace every
 * configured token file, or raise a named alarm with the current token's end
 * time when renewal fails. */
export async function renewGithubInstallationToken(
  config: TokenRenewalConfig,
  deps: TokenRenewalDeps = {},
): Promise<TokenRenewalOutcome> {
  const nowMs = deps.nowMs ?? (() => Temporal.Now.instant().epochMilliseconds);
  const fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const prior = readRenewalState(config.stateFile);

  const loaded = loadPrivateKey(config.privateKeyFile);
  if (!loaded.ok)
    return emitFailureAlarm(
      config,
      prior,
      loaded.reason,
      undefined,
      nowMs(),
      deps,
    );

  const jwt = createAppJwt(config.appId, loaded.key, nowMs());
  const minted = await mintWithRetry(config, jwt, fetchFn, nowMs, sleep);
  if (!minted.ok)
    return emitFailureAlarm(
      config,
      prior,
      minted.reason,
      minted.httpStatus,
      nowMs(),
      deps,
    );

  if (!writeAllTokenFiles(config, minted.token, deps.fileOps).ok)
    return emitFailureAlarm(
      config,
      prior,
      "token-write-failed",
      undefined,
      nowMs(),
      deps,
    );

  return recordRenewalSuccess(config, prior, minted, nowMs(), deps);
}
