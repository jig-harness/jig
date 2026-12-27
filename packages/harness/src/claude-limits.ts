// The subscription usage endpoint reports account-wide windows without
// starting Claude Code or sending a model request.
import { dirname, join } from "node:path";
import { credentialKey } from "../../../plugin/shared/outbound/budget.ts";
import { outboundFailure } from "../../../plugin/shared/outbound/failure.ts";
import {
  currentLedgerPath,
  withCaller,
} from "../../../plugin/shared/outbound/ledger.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import { readRegularSync } from "./bounded.ts";
import type { LimitsWindow } from "./limits-command.ts";
import {
  closed,
  fields,
  listOf,
  oneOf,
  parseJson,
  that,
  whole,
} from "./shape.ts";
import { entryFile, writeJsonFile } from "./shared/gh-cache-storage.ts";
import { coalesce } from "./shared/outbound/coalesce.ts";
import {
  answerFailure,
  type HttpResult,
  readHttp,
} from "./shared/outbound/http.ts";
import { now } from "./time.ts";

const SYSTEM = "claude-subscription";
const DESTINATION = "Claude subscription usage";
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const BODY_BYTES = 16_384;
const REUSE_MS = 60_000;
const WINDOWS = { short: "five_hour", weekly: "seven_day" } as const;

const percent = that(
  (value): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0,
);
const cachedReading = closed({
  atMs: whole(0),
  windows: listOf(
    closed({
      name: oneOf(["short", "weekly"]),
      usedPercent: percent,
      resetsAtMs: whole(0),
    }),
    0,
    2,
  ),
});

interface Reading {
  readonly windows: readonly LimitsWindow[];
  /** The sign-in may start Claude, but not read what it has used. */
  readonly isRefused?: boolean;
}

function freshReading(
  file: string,
  atMs: number,
): (Reading & { atMs: number }) | undefined {
  const read = readRegularSync(file, "the Claude usage cache", BODY_BYTES);
  if (!read.ok) return undefined;
  const parsed = parseJson(
    read.bytes.toString("utf8"),
    cachedReading,
    "the Claude usage cache",
  );
  if (!parsed.ok) return undefined;
  const { atMs: readAt, windows } = parsed.value;
  return readAt <= atMs &&
    atMs < readAt + REUSE_MS &&
    windows.every(({ resetsAtMs }) => resetsAtMs === 0 || resetsAtMs > atMs)
    ? { windows, atMs: readAt }
    : undefined;
}

const invalid = (): HttpResult<never> => ({
  ok: false,
  failure: outboundFailure(
    "invalid",
    "Claude did not report readable usage windows",
  ),
});

function parseWindow(
  name: string,
  value: unknown,
  atMs: number,
): LimitsWindow | undefined {
  const window = fields(value, "usage window");
  if (!window.ok) return undefined;
  const used = percent(window.value.utilization, "utilization");
  const reset = window.value.resets_at;
  if (!used.ok) return undefined;
  // A present, unspent window can be idle until its next use starts a timer.
  if (reset === null && used.value < 100)
    return { name, usedPercent: used.value, resetsAtMs: 0 };
  if (typeof reset !== "string") return undefined;
  const resetsAtMs = parseMs(reset);
  return resetsAtMs > atMs && resetsAtMs <= atMs + 8 * 86_400_000
    ? { name, usedPercent: used.value, resetsAtMs }
    : undefined;
}

function parseWindows(body: string): HttpResult<readonly LimitsWindow[]> {
  const usage = parseJson(body, fields, "Claude usage");
  if (!usage.ok) return invalid();
  const windows: LimitsWindow[] = [];
  const atMs = now();
  for (const [name, field] of Object.entries(WINDOWS)) {
    const value = usage.value[field];
    if (value === null || value === undefined) continue;
    const window = parseWindow(name, value, atMs);
    if (window === undefined) return invalid();
    windows.push(window);
  }
  return windows.length === 0 ? invalid() : { ok: true, value: windows };
}

async function readAnswer(
  response: Response,
  tookMs: number,
): Promise<HttpResult<readonly LimitsWindow[]>> {
  const failure = answerFailure({ destination: DESTINATION }, response, tookMs);
  if (failure !== null) {
    response.body?.cancel().catch(() => undefined);
    return { ok: false, failure };
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return invalid();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parseWindows(body + decoder.decode());
    size += value.byteLength;
    if (size > BODY_BYTES) {
      reader.cancel().catch(() => undefined);
      return invalid();
    }
    body += decoder.decode(value, { stream: true });
  }
}

async function askWindows(
  token: string,
  key: string,
  fetchImpl: typeof fetch | undefined,
): Promise<Reading> {
  const read = await withCaller("jig limits", () =>
    readHttp(
      {
        system: SYSTEM,
        operation: "UsageRead",
        url: USAGE_URL,
        destination: DESTINATION,
        headers: {
          authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
          accept: "application/json",
        },
        timeoutMs: 5_000,
        fetchImpl,
      },
      key,
      readAnswer,
    ),
  );
  // A probe-level refusal says nothing about whether the model can run.
  return read.ok
    ? { windows: read.value }
    : { windows: [], isRefused: read.failure.code === "unauthorized" };
}

const pending = new Map<string, Promise<unknown>>();

async function readUsage(
  token: string,
  fetchImpl: typeof fetch | undefined,
): Promise<Reading & { atMs: number }> {
  const key = credentialKey(SYSTEM, token);
  const dir = join(dirname(currentLedgerPath()), "claude-usage");
  const file = entryFile(dir, key, DESTINATION);
  const atMs = now();
  const cached = freshReading(file, atMs);
  if (cached !== undefined) return cached;
  return coalesce(pending, file, async () => {
    try {
      const reading = await askWindows(token, key, fetchImpl);
      // Keep only the normalized windows or their absence. A refusal is not
      // kept, because its reason would be lost.
      if (!reading.isRefused)
        writeJsonFile(dir, file, { atMs, windows: reading.windows });
      return { ...reading, atMs };
    } finally {
      pending.delete(file);
    }
  });
}

export async function claudeLimits(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
) {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (
    !token ||
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_AUTH_TOKEN ||
    env.ANTHROPIC_BASE_URL
  )
    return {
      state: "unknown",
      reason: "no Claude subscription sign-in was supplied",
    } as const;
  const {
    windows: observed,
    isRefused,
    atMs,
  } = await readUsage(token, fetchImpl);
  if (isRefused)
    return {
      state: "unknown",
      reason: "this Claude sign-in may not read its usage",
      cause: "not-permitted",
    } as const;
  if (observed.length === 0)
    return {
      state: "unknown",
      reason: "Claude did not report readable usage windows",
    } as const;
  const idleWindows = observed.flatMap(({ name, usedPercent, resetsAtMs }) =>
    resetsAtMs === 0 ? [{ name, usedPercent }] : [],
  );
  const windows = observed
    .filter(({ resetsAtMs }) => resetsAtMs > 0)
    .map((window) => ({
      ...window,
      durationMs: (window.name === "weekly" ? 7 * 24 : 5) * 3_600_000,
    }));
  const reading = {
    windows,
    readAtMs: atMs,
    ...(idleWindows.length ? { idleWindows } : {}),
  };
  const spent = windows.filter(({ usedPercent }) => usedPercent >= 100);
  if (spent.length === 0)
    return {
      state: "ok",
      reason: "Claude reports usage remaining",
      ...reading,
    } as const;
  const resetsAtMs = Math.max(...spent.map((window) => window.resetsAtMs));
  return {
    state: "rate-limited",
    reason: "Claude reports a spent usage window",
    resetsAtMs,
    ...reading,
  } as const;
}
