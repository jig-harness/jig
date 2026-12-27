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
  readonly name: "short" | "weekly" | "monthly";
  readonly group?: QuotaGroup;
  readonly usedPercent: number;
  readonly resetsAtMs: number;
  readonly durationMs?: number;
}

export interface Look {
  readonly state: string;
  readonly resetsAtMs: number | null;
  readonly reason: string;
  readonly windows?: unknown;
  readonly idleWindows?: unknown;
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

function accountKey({ kind }: Runner, signInPath: string | undefined): string {
  if (!signInPath) return `${kind}:unit-sign-in`;
  try {
    return `${kind}:${realpathSync(signInPath)}`;
  } catch {
    return `${kind}:${resolve(signInPath)}`;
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

const isWindowName = (name: unknown): name is Window["name"] =>
  name === "short" || name === "weekly" || name === "monthly";

function isWindow(value: unknown): value is Window {
  if (!value || typeof value !== "object") return false;
  const { name, group, usedPercent, resetsAtMs } = value as Record<
    string,
    unknown
  >;
  return (
    isWindowName(name) &&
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
    .map(({ name, group, usedPercent, resetsAtMs, durationMs }) => ({
      name,
      ...(group ? { group } : {}),
      usedPercent,
      resetsAtMs,
      ...(durationMs && Number.isSafeInteger(durationMs) && durationMs > 0
        ? { durationMs }
        : {}),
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
    if (window.group !== group || window.name === "monthly") return false;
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

export type QuotaWindow = Pick<Window, "name" | "group">;
type IdleWindow = Pick<Window, "name" | "usedPercent">;

function isIdleWindow(value: unknown): value is IdleWindow {
  if (!value || typeof value !== "object") return false;
  const { name, usedPercent } = value as Record<string, unknown>;
  return (
    (name === "short" || name === "weekly") &&
    typeof usedPercent === "number" &&
    usedPercent >= 0 &&
    usedPercent < 100
  );
}

export function quotaWindows(runner: Runner): QuotaWindow[] {
  const group = quotaGroup(runner);
  const names: Window["name"][] = ["short", "weekly"];
  if (runner.kind === "opencode") names.push("monthly");
  return names.map((name) => ({ name, ...(group && { group }) }));
}

const sameWindow = (a: QuotaWindow, b: QuotaWindow) =>
  a.name === b.name && a.group === b.group;

function quotaEvidence(seen: Look, nowMs: number) {
  const idle = Array.isArray(seen.idleWindows)
    ? seen.idleWindows.filter(isIdleWindow)
    : [];
  return [...activeWindows(seen.windows, nowMs), ...idle];
}

/** A reset time is evidence for a particular window only when the reading
 * from which it came covered all the account's relevant windows. */
export function refusedWindows(
  runner: Runner,
  seen: Look | undefined,
  reset: number | undefined,
  nowMs: number,
) {
  const needed = quotaWindows(runner);
  if (!seen || seen.cause || !seen.readAtMs || seen.readAtMs > nowMs)
    return needed;
  if (seen.state !== "ok" && seen.state !== "rate-limited") return needed;
  const coverage = quotaEvidence(seen, nowMs);
  if (
    !needed.every(
      (key) =>
        coverage.filter((window) => sameWindow(key, window)).length === 1,
    )
  )
    return needed;
  const active = activeWindows(seen.windows, nowMs);
  const matching = needed.filter((key) =>
    active.some(
      (window) => sameWindow(key, window) && window.resetsAtMs === reset,
    ),
  );
  return matching.length ? matching : needed;
}

export function hasQuotaRoom(
  seen: Look,
  needed: readonly QuotaWindow[],
  nowMs: number,
): boolean {
  if (seen.state !== "ok" || seen.cause !== undefined) return false;
  const evidence = quotaEvidence(seen, nowMs);
  return needed.every((key) => {
    const [match, duplicate] = evidence.filter((window) =>
      sameWindow(key, window),
    );
    return (
      match !== undefined && duplicate === undefined && match.usedPercent < 100
    );
  });
}

export function accountWaitKey(runner: Runner, signInPath: string | undefined) {
  return createHash("sha256")
    .update(accountKey(runner, signInPath))
    .digest("hex");
}

export function legacyLimitFile(
  config: ReportsConfig,
  runner: Runner,
  credential: string | undefined,
) {
  const digest = createHash("sha256")
    .update(accountKey(runner, credential))
    .update(quotaGroup(runner) ?? "")
    .digest("hex");
  return join(config.state, `${config.instance}.learned-limit-${digest}`);
}

export const outsideReportedLimit = outsideLimit;
