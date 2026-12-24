// Scope: managed OpenCode configuration, key-file checks, policy and inline
// settings generation, NDJSON usage and refusal parsing, and OpenCode Go
// pre-launch usage window reads (`jig limits opencode`). The harness reads the
// key file outside the isolation and passes the key only to the local gateway
// (opencode-gateway.ts), so the isolated agent sees neither the file nor the key.
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { classifyProviderRefusal } from "../../../plugin/shared/outbound/provider-refusal.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import type { Environment } from "./agent-env.ts";
import { readRegularSync } from "./bounded.ts";
import { resetText } from "./codex-sign-in.ts";
import type { LimitsWindow } from "./limits-command.ts";
import { authorityOf, MODEL_PORT, type ModelHost } from "./model-gateway.ts";
import { insideCheckout } from "./outside-checkout.ts";
import { overlaps } from "./paths.ts";
import {
  errorName,
  limitReached,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import {
  cappedUntil,
  farReset,
  readUsage,
  USAGE_WINDOWS,
  type UsageWindows,
} from "./shared/outbound/opencode-go-usage.ts";
import { fields, type Fields, type Parsed, parseJson, whole } from "./shape.ts";
import { now } from "./time.ts";

/** The runner's provider base URL, set on the harness environment alone. */
export const OPENCODE_BASE_URL_ENV = "JIG_OPENCODE_BASE_URL";
/** The runner's API key file (0600, regular file outside checkouts), read outside isolation. */
export const OPENCODE_KEY_FILE_ENV = "JIG_OPENCODE_KEY_FILE";
/** Additional operator-listed host:port pairs admitted for CONNECT tunnels, comma-separated. */
export const OPENCODE_HOSTS_ENV = "JIG_OPENCODE_HOSTS";
/** Read-only XDG_CONFIG_HOME mount inside the isolation holding global policy pins. */
export const OPENCODE_CONFIG_DIR = "/run/jig/opencode-config";
/** Placeholder key handed to OpenCode inside isolation; the gateway replaces it outside. */
export const OPENCODE_PLACEHOLDER_KEY = "jig-gateway";

/** OpenCode model identifier: `<provider>/<model>[#<variant>]`, disjoint from Claude/Codex/Gemini. */
export const OPENCODE_MODEL_RE =
  /^[a-z][a-z0-9-]*\/[A-Za-z0-9._:+-]+(?:\/[A-Za-z0-9._:+-]+)*(?:#[A-Za-z0-9._:+-]+)?$/;

const PROVIDER_RE = /^[a-z][a-z0-9-]{0,63}$/;
const LOOPBACK_RE = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;
const HOST_PORT_RE =
  /^(?<host>[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?):(?<port>[1-9][0-9]{0,4})$/;
const KEY_FILE_MAX_BYTES = 4096;
/** A line of an environment file, which may hold another account's sign-in: no key. */
const VARIABLE_RE = /^[A-Z][A-Z0-9_]*=[^=]/;
const OPENCODE_LOOK_MS = 10_000;
const TOKENS = whole(0);

const held = <T>(parsed: Parsed<T>): T | undefined =>
  parsed.ok ? parsed.value : undefined;

/** The provider prefix of an OpenCode `<provider>/<model>` slug, or undefined. */
export function opencodeProviderOf(model: string): string | undefined {
  if (!OPENCODE_MODEL_RE.test(model)) return undefined;
  const provider = model.slice(0, model.indexOf("/"));
  return PROVIDER_RE.test(provider) ? provider : undefined;
}

/** The `-m` argument for `opencode run`, folding effort into `#<variant>` when given. */
export function opencodeModelArg(
  model: string,
  effort: "low" | "medium" | "high" | "max" | undefined,
): string {
  if (effort === undefined) return model;
  const base = model.split("#")[0] ?? model;
  return `${base}#${effort}`;
}

function hasBadUrlChars(raw: string): boolean {
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || ch === "\\") return true;
  }
  return false;
}

function baseUrlPathProblem(raw: string, url: URL): string | undefined {
  if (url.username !== "" || url.password !== "")
    return `${OPENCODE_BASE_URL_ENV} must not carry a username or password`;
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(raw))
    return `${OPENCODE_BASE_URL_ENV} must not carry a query or fragment`;
  const written = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]+)(\/[^?#\\]*)?$/i.exec(raw);
  if (
    written === null ||
    written[1]?.startsWith("@") ||
    written[1]?.startsWith(":@")
  )
    return `${OPENCODE_BASE_URL_ENV} is not a plain URL`;
  const path = written[2] ?? "";
  if (/%/.test(path) || path.split("/").some((p) => p === "." || p === ".."))
    return `${OPENCODE_BASE_URL_ENV} must not carry percent escapes or dot segments`;
  return undefined;
}

/** Validates `JIG_OPENCODE_BASE_URL`: plain `https://` URL, or `http://` on explicit loopback. */
export function opencodeBaseUrlOf(env: Environment): Outcome<URL> {
  const raw = env[OPENCODE_BASE_URL_ENV];
  if (!raw)
    return refuse(
      "dependency-unavailable",
      `opencode has no base address: set ${OPENCODE_BASE_URL_ENV} in the harness's environment`,
    );
  if (hasBadUrlChars(raw) || raw !== raw.trim() || !URL.canParse(raw))
    return refuse(
      "dependency-unavailable",
      `${OPENCODE_BASE_URL_ENV} is not a valid URL`,
    );
  const url = new URL(raw);
  const problem = baseUrlPathProblem(raw, url);
  if (problem !== undefined) return refuse("dependency-unavailable", problem);
  const isLoopbackHttp =
    url.protocol === "http:" && LOOPBACK_RE.test(url.hostname);
  if (url.protocol !== "https:" && !isLoopbackHttp)
    return refuse(
      "dependency-unavailable",
      `${OPENCODE_BASE_URL_ENV} must be an https address`,
    );
  return ok(url);
}

/** Parses optional comma-separated `host:port` pairs from `JIG_OPENCODE_HOSTS`. */
export function opencodeExtraHostsOf(
  env: Environment,
): Outcome<readonly ModelHost[]> {
  const given = env[OPENCODE_HOSTS_ENV];
  if (given === undefined || given.trim() === "") return ok([]);
  const hosts: ModelHost[] = [];
  for (const part of given.split(",")) {
    const groups = HOST_PORT_RE.exec(part.trim())?.groups;
    const port = groups === undefined ? Number.NaN : Number(groups.port);
    if (groups === undefined || port > 65_535)
      return refuse(
        "dependency-unavailable",
        `${OPENCODE_HOSTS_ENV} must list host:port pairs separated by commas`,
      );
    hosts.push({ host: groups.host ?? "", port });
  }
  return ok(hosts);
}

/** Base URL's own `host:port` combined with operator-listed extra hosts, deduplicated. */
export function opencodeAllowedHosts(
  baseUrl: URL,
  extraHosts: readonly ModelHost[],
): readonly ModelHost[] {
  const defaultPort = baseUrl.protocol === "https:" ? 443 : 80;
  const primary: ModelHost = {
    host: baseUrl.hostname.replace(/^\[|\]$/g, ""),
    port: Number(baseUrl.port || String(defaultPort)),
  };
  const seen = new Set<string>();
  const out: ModelHost[] = [];
  for (const entry of [primary, ...extraHosts]) {
    const key = authorityOf(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** Whether `baseUrl` points at OpenCode Go, which publishes `/zen/go/v1/usage`. */
export function isOpencodeGoBaseUrl(baseUrl: URL): boolean {
  return (
    baseUrl.pathname === "/zen/go" || baseUrl.pathname.startsWith("/zen/go/")
  );
}

function keyFileStatProblem(
  path: string,
  peers: readonly string[],
): string | undefined {
  let stat: ReturnType<typeof lstatSync>;
  let real: string;
  try {
    stat = lstatSync(path);
    real = realpathSync.native(path);
  } catch (error) {
    return `${OPENCODE_KEY_FILE_ENV} cannot be read (${errorName(error)})`;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || real !== path)
    return `${OPENCODE_KEY_FILE_ENV} must be a regular file with no symlink segments`;
  if (stat.nlink !== 1)
    return `${OPENCODE_KEY_FILE_ENV} must not be hard-linked elsewhere`;
  const uid = process.getuid?.();
  if (uid === undefined || stat.uid !== uid || (stat.mode & 0o7077) !== 0)
    return `${OPENCODE_KEY_FILE_ENV} must belong to this user with private (0600) permissions`;
  if (insideCheckout(real))
    return `${OPENCODE_KEY_FILE_ENV} must sit outside every repository checkout`;
  if (
    peers
      .map((peer) => (existsSync(peer) ? realpathSync.native(peer) : peer))
      .some((peer) => overlaps(real, peer))
  )
    return `${OPENCODE_KEY_FILE_ENV} must be disjoint from the workspace, output directory, snapshot and plugin`;
  return undefined;
}

/** Validates and reads the first-line API key from `JIG_OPENCODE_KEY_FILE`. */
export function readOpencodeKey(
  env: Environment,
  peers: readonly string[] = [],
): Outcome<{ readonly path: string; readonly key: string }> {
  const path = env[OPENCODE_KEY_FILE_ENV];
  if (!path || path.trim() === "")
    return refuse(
      "credential-revoked",
      `opencode has no sign-in: set ${OPENCODE_KEY_FILE_ENV} to a private (0600) key file`,
    );
  if (path !== path.trim() || /\p{Cc}/u.test(path) || !isAbsolute(path))
    return refuse(
      "credential-revoked",
      `${OPENCODE_KEY_FILE_ENV} must be a plain absolute path`,
    );
  const problem = keyFileStatProblem(path, peers);
  if (problem !== undefined) return refuse("credential-revoked", problem);
  const read = readRegularSync(
    path,
    "the opencode key file",
    KEY_FILE_MAX_BYTES,
    false,
  );
  if (!read.ok) return refuse("credential-revoked", read.problem);
  const key = read.bytes.toString("utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (key === "" || /\s|\p{Cc}/u.test(key) || VARIABLE_RE.test(key))
    return refuse(
      "credential-revoked",
      `${OPENCODE_KEY_FILE_ENV} holds no valid API key on its first line`,
    );
  return ok({ path, key });
}

const BLOCKED_TOOLS = ["websearch", "webfetch", "question"] as const;
const TOOL_DENIALS = BLOCKED_TOOLS.map((action) => ({
  action: "tool.use",
  resource: `${action}:*`,
  effect: "deny",
}));

/** Writes the read-only global OpenCode 2.x policy file holding the run to `provider` alone. */
export function writeOpencodePolicyDir(
  dir: string,
  provider: string,
): Outcome<void> {
  try {
    const configDir = join(dir, "opencode");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const policy = {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: provider, effect: "allow" },
        { action: "plugin.use", resource: "*", effect: "deny" },
        ...TOOL_DENIALS,
      ],
    };
    writeFileSync(
      join(configDir, "opencode.json"),
      `${JSON.stringify(policy, null, 2)}\n`,
      { mode: 0o444 },
    );
    return ok(undefined);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `opencode policy could not be written (${errorName(error)})`,
    );
  }
}

/** Native OpenCode 2.x inline settings (`OPENCODE_CONFIG_CONTENT`, evaluated last-wins). */
export function opencodeConfigContent(provider: string): string {
  const allowedActions = [
    "read",
    "edit",
    "glob",
    "grep",
    "shell",
    "skill",
    "subagent",
    "external_directory",
  ];
  return JSON.stringify({
    providers: {
      [provider]: {
        settings: {
          apiKey: OPENCODE_PLACEHOLDER_KEY,
          baseURL: `http://127.0.0.1:${MODEL_PORT}`,
        },
      },
    },
    share: "disabled",
    update: "disable",
    websearch: false,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...allowedActions.map((action) => ({
        action,
        resource: "*",
        effect: "allow",
      })),
      ...BLOCKED_TOOLS.map((action) => ({
        action,
        resource: "*",
        effect: "deny",
      })),
    ],
    policies: TOOL_DENIALS,
  });
}

interface StepTokens {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number | undefined;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
}

function optionalToken(
  value: unknown,
  label: string,
):
  | { readonly ok: true; readonly value: number | undefined }
  | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  const parsed = held(TOKENS(value, label));
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

function readStepCache(
  raw: unknown,
):
  | { readonly read: number | undefined; readonly write: number | undefined }
  | undefined {
  if (raw === undefined) return { read: undefined, write: undefined };
  const cache = held(fields(raw, "cache"));
  if (cache === undefined) return undefined;
  const read = optionalToken(cache.read, "cacheRead");
  const write = optionalToken(cache.write, "cacheWrite");
  return read.ok && write.ok
    ? { read: read.value, write: write.value }
    : undefined;
}

function readStepTokens(part: Fields | undefined): StepTokens | undefined {
  const t = held(fields(part?.tokens, "tokens"));
  const input = held(TOKENS(t?.input, "input"));
  const output = held(TOKENS(t?.output, "output"));
  if (t === undefined || input === undefined || output === undefined)
    return undefined;
  const reasoning = optionalToken(t.reasoning, "reasoning");
  const cache = readStepCache(t.cache);
  if (!reasoning.ok || cache === undefined) return undefined;
  return {
    input,
    output,
    reasoning: reasoning.value,
    cacheRead: cache.read,
    cacheWrite: cache.write,
  };
}

interface UsageTotals {
  steps: number;
  input: number;
  output: number;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
  reasoning: number | undefined;
}

const addOptional = (
  current: number | undefined,
  delta: number | undefined,
): number | undefined =>
  delta === undefined ? current : (current ?? 0) + delta;

function addStep(totals: UsageTotals, step: StepTokens): void {
  totals.steps += 1;
  totals.input += step.input;
  totals.output += step.output;
  totals.cacheRead = addOptional(totals.cacheRead, step.cacheRead);
  totals.cacheWrite = addOptional(totals.cacheWrite, step.cacheWrite);
  totals.reasoning = addOptional(totals.reasoning, step.reasoning);
}

const MAX_STREAM_LINE_CHARS = 1024 * 1024;

export interface OpencodeUsageEntry {
  readonly provider?: string | undefined;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  readonly reasoning?: number | undefined;
}

export interface OpencodeUsageStream {
  write(chunk: Buffer | string): void;
  finish(): readonly OpencodeUsageEntry[] | undefined;
}

function consumeStepLine(line: string, totals: UsageTotals): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return true;
  const event = held(parseJson(trimmed, fields, "event"));
  if (event === undefined) return false;
  if (event.type !== "step_finish") return true;
  const step = readStepTokens(held(fields(event.part, "part")));
  if (step === undefined) return false;
  addStep(totals, step);
  return true;
}

/** Incrementally aggregates `step_finish` usage across arbitrary stdout lengths beyond the tail buffer. */
export function createOpencodeUsageStream(model: string): OpencodeUsageStream {
  const totals: UsageTotals = {
    steps: 0,
    input: 0,
    output: 0,
    cacheRead: undefined,
    cacheWrite: undefined,
    reasoning: undefined,
  };
  let valid = true;
  let pending = "";
  let skippingOverlong = false;
  const decoder = new TextDecoder("utf-8");

  const handleLine = (line: string): void => {
    if (valid && !consumeStepLine(line, totals)) valid = false;
  };

  const feedText = (text: string): void => {
    let cursor = text;
    if (skippingOverlong) {
      const nl = cursor.indexOf("\n");
      if (nl < 0) return;
      skippingOverlong = false;
      cursor = cursor.slice(nl + 1);
    }
    const lines = `${pending}${cursor}`.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) handleLine(line);
    if (pending.length > MAX_STREAM_LINE_CHARS) {
      if (pending.trimStart().startsWith("{")) valid = false;
      pending = "";
      skippingOverlong = true;
    }
  };

  return {
    write(chunk: Buffer | string): void {
      if (!valid) return;
      const text =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      feedText(text);
    },
    finish(): readonly OpencodeUsageEntry[] | undefined {
      const rest = decoder.decode();
      if (rest !== "") feedText(rest);
      if (!skippingOverlong && pending !== "") handleLine(pending);
      pending = "";
      if (!valid || totals.steps === 0) return undefined;
      return [
        {
          provider: opencodeProviderOf(model) ?? "opencode",
          model,
          input: totals.input,
          output: totals.output,
          cacheRead: totals.cacheRead,
          cacheWrite: totals.cacheWrite,
          reasoning: totals.reasoning,
        },
      ];
    },
  };
}

/** Sums `step_finish` token counts from OpenCode NDJSON stdout; fails closed on malformed JSON lines. */
export function opencodeUsage(
  stdout: string,
  model: string,
): readonly OpencodeUsageEntry[] | undefined {
  const stream = createOpencodeUsageStream(model);
  stream.write(stdout);
  return stream.finish();
}

/** Maps an OpenCode JSON `error` event on stdout to the agreed refusal codes. */
export function opencodeStdoutRefusal(stdout: string): Refusal | undefined {
  const refusal = classifyProviderRefusal(stdout, now(), null, "opencode");
  if (refusal === null) return undefined;
  if (refusal.class === "unauthorized")
    return refuse(
      "unauthorized",
      "the model's service refused the opencode sign-in while the agent ran",
    );
  const resetsAtMs = refusal.resetAtMs ?? undefined;
  return limitReached(
    "budget-exhausted",
    `the opencode account's usage limit was reached while the agent ran; ${resetText(resetsAtMs)}`,
    resetsAtMs,
  );
}

/** Result of checking an OpenCode account's limits before claiming or starting work. */
export interface OpencodeLook {
  readonly state: "ok" | "rate-limited" | "credential-revoked" | "unknown";
  readonly resetsAtMs?: number | undefined;
  readonly reason: string;
  readonly windows?: readonly LimitsWindow[] | undefined;
}

/** The plan's windows under the names every tool's answer uses. */
const windowsOf = (usage: UsageWindows): readonly LimitsWindow[] =>
  USAGE_WINDOWS.map((name) => ({
    name: name === "rolling" ? "short" : name,
    usedPercent: usage[name].percent,
    resetsAtMs: parseMs(usage[name].resetsAt),
    ...(name === "weekly" ? { durationMs: 7 * 86_400_000 } : {}),
  }));

/** Queries OpenCode Go's usage endpoint via the governed outbound transport. */
export async function lookAtOpencodeUsage(
  baseUrl: URL,
  keyPath: string,
  key: string,
): Promise<OpencodeLook> {
  const identity = createHash("sha256")
    .update(`${keyPath}\n${baseUrl.href}`)
    .digest("hex")
    .slice(0, 16);
  const result = await readUsage({
    baseUrl: baseUrl.href,
    identity: `opencode-go:${identity}`,
    credential: key,
    timeoutMs: OPENCODE_LOOK_MS,
  });
  if (!result.ok) {
    const { failure } = result;
    if (failure.code === "unauthorized")
      return { state: "credential-revoked", reason: failure.reason };
    if (failure.code === "rate-limited")
      return {
        state: "rate-limited",
        resetsAtMs: failure.until,
        reason: failure.reason,
      };
    return { state: "unknown", reason: failure.reason };
  }
  const current = now();
  if (farReset(result.value, current) !== null)
    return {
      state: "unknown",
      reason:
        "OpenCode Go's usage endpoint reported an unreasonable reset time",
    };
  const windows = windowsOf(result.value);
  const capped = cappedUntil(result.value, current);
  if (capped !== null)
    return {
      state: "rate-limited",
      resetsAtMs: capped.resetAtMs,
      windows,
      reason: `the opencode account's usage limit is reached (${capped.windows.join(", ")}); ${resetText(capped.resetAtMs)}`,
    };
  return {
    state: "ok",
    reason: "the sign-in serves and no limit is reached",
    windows,
  };
}

/** Pre-claim look for `jig limits opencode`: checks the key file, and usage windows for OpenCode Go. */
export async function lookAtOpencode(env: Environment): Promise<OpencodeLook> {
  const key = readOpencodeKey(env);
  if (!key.ok) return { state: "credential-revoked", reason: key.reason };
  const baseUrl = opencodeBaseUrlOf(env);
  if (!baseUrl.ok) return { state: "unknown", reason: baseUrl.reason };
  if (!isOpencodeGoBaseUrl(baseUrl.value))
    return {
      state: "unknown",
      reason:
        "signed in; this opencode provider publishes no usage windows beforehand",
    };
  return lookAtOpencodeUsage(baseUrl.value, key.value.path, key.value.key);
}
