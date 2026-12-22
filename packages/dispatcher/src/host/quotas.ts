// The host reads quotas without an agent. The credential used for a Claude
// usage read belongs to the limits command alone.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostConfig, Runner } from "./config.ts";
import { holdAlone } from "./process.ts";

export const DEFAULT_LIMIT_MS = 3_600_000;
const LONGEST_MS = 31 * 86_400_000;
const REUSE_MS = 60_000;

/** A positive epoch millisecond supported by Temporal.Instant. */
export const isResetTime = (ms: number) =>
  Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15;

export type QuotaGroup = "gemini" | "claude-gpt";

export function quotaGroup(runner: Runner): QuotaGroup | undefined {
  if (runner.kind !== "antigravity") return undefined;
  return /^(claude|gpt)(-|$)/i.test(runner.model) ? "claude-gpt" : "gemini";
}

export interface Window {
  readonly name: "short" | "weekly";
  readonly group?: QuotaGroup;
  readonly usedPercent: number;
  readonly resetsAtMs: number;
}

export interface Look {
  readonly state: string;
  readonly resetsAtMs: number | null;
  readonly reason: string;
  readonly windows?: unknown;
  readonly readAtMs?: number;
  readonly cause?: unknown;
}

export function quotaPrivatePaths(
  runners: readonly Runner[],
): Record<string, string> {
  const paths = runners.flatMap(({ quotaSource }) =>
    quotaSource ? [quotaSource] : [],
  );
  return paths.length > 0
    ? { JIG_QUOTA_PRIVATE_PATHS: JSON.stringify(paths) }
    : {};
}

function fileError(error: unknown): error is Error & { code: string } {
  return (
    error instanceof Error && "code" in error && typeof error.code === "string"
  );
}

type QuotaSignIn =
  | { readonly state: "ready"; readonly token: string }
  | { readonly state: "access-expired" | "sign-in-ended" | "read-failed" };

/** Only Claude Code renews the profile. A read never uses its renewal token. */
export function quotaSignIn(profile: string, nowMs: number): QuotaSignIn {
  try {
    const file = join(profile, ".credentials.json");
    const info = lstatSync(file);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 64_000)
      return { state: "read-failed" };
    const oauth = JSON.parse(readFileSync(file, "utf8"))?.claudeAiOauth;
    if (typeof oauth?.accessToken !== "string" || !oauth.accessToken)
      return { state: "sign-in-ended" };
    if (Number(oauth.expiresAt) <= nowMs)
      return {
        state:
          typeof oauth.refreshToken === "string" && oauth.refreshToken
            ? "access-expired"
            : "sign-in-ended",
      };
    return { state: "ready", token: oauth.accessToken };
  } catch (error) {
    if (fileError(error) && "code" in error && error.code === "ENOENT")
      return { state: "sign-in-ended" };
    // A parse error can include the credential file's contents.
    if (error instanceof SyntaxError || fileError(error))
      return { state: "read-failed" };
    throw error;
  }
}

function accountKey({ kind }: Runner, credential: string | undefined): string {
  if (!credential) return `${kind}:unit-sign-in`;
  try {
    return `${kind}:${realpathSync(credential)}`;
  } catch {
    return `${kind}:${resolve(credential)}`;
  }
}

/** Runners that are read through one sign-in share its reading. */

/** Opaque digest of the account a runner reads quotas from, safe to store on disk. */
export function accountDigest(
  runner: Runner,
  unitSignIn?: Readonly<Record<string, string>>,
): string {
  const credential =
    runner.quotaSource ??
    runner.signIn ??
    {
      codex: unitSignIn?.CODEX_HOME,
      antigravity: unitSignIn?.JIG_ANTIGRAVITY_HOME,
      opencode: unitSignIn?.JIG_OPENCODE_KEY_FILE,
      claude: undefined,
    }[runner.kind];
  return createHash("sha256")
    .update(accountKey(runner, credential))
    .update(runner.baseUrl ?? "")
    .digest("hex");
}

function isWindow(value: unknown): value is Window {
  if (!value || typeof value !== "object") return false;
  const { name, group, usedPercent, resetsAtMs } = value as Record<
    string,
    unknown
  >;
  return (
    (name === "short" || name === "weekly") &&
    (group === undefined || group === "gemini" || group === "claude-gpt") &&
    typeof usedPercent === "number" &&
    Number.isFinite(usedPercent) &&
    usedPercent >= 0 &&
    typeof resetsAtMs === "number" &&
    Number.isSafeInteger(resetsAtMs)
  );
}

export function activeWindows(value: unknown, nowMs: number): Window[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isWindow)
    .filter((window) => window.resetsAtMs > nowMs)
    .map(({ name, group, usedPercent, resetsAtMs }) => ({
      name,
      ...(group ? { group } : {}),
      usedPercent,
      resetsAtMs,
    }));
}

/** Whether the runner's windows have reached a reserve or a model-group limit. */
export function windowLimit(
  look: Look,
  runner: Runner,
  nowMs: number,
): { reason: string; resetsAtMs: number } | undefined {
  if (look.state !== "ok") return undefined;
  const group = quotaGroup(runner);
  const reached = activeWindows(look.windows, nowMs).filter((window) => {
    if (window.group !== group) return false;
    const kept = runner.reserve?.[window.name] ?? (group ? 0 : undefined);
    return kept !== undefined && window.usedPercent >= 100 - kept;
  });
  if (reached.length === 0) return undefined;
  return {
    reason: group
      ? "The model group reached its usage limit or reserve"
      : `The ${reached.map(({ name }) => name).join(" and ")} quota reached the configured reserve`,
    resetsAtMs: Math.max(...reached.map(({ resetsAtMs }) => resetsAtMs)),
  };
}

export function sharedQuota(
  clock: { now(): number },
  keyOf: (runner: Runner) => string,
) {
  const cached = new Map<
    string,
    { until: number; read: Promise<Look | undefined> }
  >();
  return function read(runner: Runner, ask: () => Promise<Look | undefined>) {
    const key = keyOf(runner);
    const now = clock.now();
    const previous = cached.get(key);
    if (previous && now < previous.until) return previous.read;
    const entry = {
      until: Number.POSITIVE_INFINITY,
      read: ask().then(
        (seen) => {
          const at = clock.now();
          const resets = activeWindows(seen?.windows, at).map(
            ({ resetsAtMs }) => resetsAtMs,
          );
          const reset = seen?.resetsAtMs;
          if (reset && reset > at) resets.push(reset);
          entry.until = Math.min(at + REUSE_MS, ...resets);
          return seen;
        },
        (error: unknown) => {
          cached.delete(key);
          throw error;
        },
      ),
    };
    cached.set(key, entry);
    return entry.read;
  };
}

type ReportsConfig = Pick<HostConfig, "state" | "instance">;
/** A report counts for every runner with the same agent sign-in, and for every
 * one with the same quota sign-in: either names the account. */
function reportFiles(config: ReportsConfig, runner: Runner): string[] {
  const { signIn, quotaSource } = runner;
  const keys = [accountKey(runner, signIn)];
  if (quotaSource) keys.push(accountKey(runner, quotaSource));
  return keys.map((key) => {
    const digest = createHash("sha256").update(key).digest("hex");
    return join(config.state, `${config.instance}.limit-${digest}`);
  });
}

function recorded(file: string): number | undefined {
  const raw = readPrivate(file);
  const reset = Number(raw);
  return Number.isSafeInteger(reset) && reset > 0 ? reset : undefined;
}

function outsideLimit(config: ReportsConfig, runner: Runner) {
  try {
    const until = reportFiles(config, runner).flatMap(
      (file) => recorded(file) ?? [],
    );
    return until.length > 0 ? Math.max(...until) : undefined;
  } catch (error) {
    if (fileError(error)) return undefined;
    throw error;
  }
}

export function reportLimit(
  config: ReportsConfig,
  runner: Runner,
  atMs: number,
  resetsAtMs = atMs + DEFAULT_LIMIT_MS,
) {
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  const asked = Math.min(resetsAtMs, atMs + LONGEST_MS);
  let until = asked;
  for (const file of reportFiles(config, runner)) {
    using _writer = holdAlone(`${file}.lock`);
    const kept = Math.max(recorded(file) ?? 0, asked);
    writePrivate(file, String(kept));
    until = Math.max(until, kept);
  }
  return until;
}

/** The dispatcher is the only writer of learned limits. Keep them separate
 * from reports made by outside consumers, which have no sign-in stamp. */
export function storedLimits(config: ReportsConfig) {
  function fileOf(runner: Runner, credential: string | undefined) {
    const digest = createHash("sha256")
      .update(accountKey(runner, credential))
      .update(quotaGroup(runner) ?? "")
      .digest("hex");
    return join(config.state, `${config.instance}.learned-limit-${digest}`);
  }

  function read(file: string, stamp: string): number {
    const [saved, raw] = readPrivate(file)?.split("\n") ?? [];
    const untilMs = Number(raw);
    return saved === stamp && isResetTime(untilMs) ? untilMs : 0;
  }

  return {
    outside: (runner: Runner) => outsideLimit(config, runner) ?? 0,
    learnedUntil(
      runner: Runner,
      credential: string | undefined,
      stamp: string,
    ) {
      try {
        return read(fileOf(runner, credential), stamp);
      } catch (error) {
        if (fileError(error)) return 0;
        throw error;
      }
    },
    remember(
      runner: Runner,
      credential: string | undefined,
      stamp: string,
      untilMs: number,
    ) {
      const file = fileOf(runner, credential);
      const kept = Math.max(read(file, stamp), untilMs);
      writePrivate(file, `${stamp}\n${kept}`);
      return kept;
    },
  };
}
