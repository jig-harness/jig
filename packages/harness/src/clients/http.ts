// Scope: bounded HTTPS fetching and streaming downloads with per-hop redirect
// validation. Every initial URL and every redirect target is checked against
// the scheme, private-network and allowed-host rules before connecting.
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";

const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])$/;
const PRIVATE_HOST =
  /^(?:127\.|10\.|0\.0\.0\.0$|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[(?:fe[89ab]|fc|fd|::1))/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface UrlPolicy {
  readonly allowLoopback: boolean;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly allowedLoopbackOrigin?: string | undefined;
}

function matchesHostRule(hostname: string, rule: string): boolean {
  const lower = hostname.toLowerCase();
  const target = rule.toLowerCase();
  return target.startsWith(".")
    ? lower.endsWith(target) && lower.length > target.length
    : lower === target;
}

/** Validates a URL (initial or redirect hop) against scheme, host and private-network rules. */
function validateUrl(raw: string, policy: UrlPolicy): Outcome<URL> {
  if (!URL.canParse(raw))
    return refuse("authority-unverified", `invalid publisher URL: ${raw}`);
  const parsed = new URL(raw);
  const isLoopback =
    policy.allowLoopback &&
    parsed.protocol === "http:" &&
    LOOPBACK.test(parsed.hostname);
  if (isLoopback) {
    if (
      policy.allowedLoopbackOrigin !== undefined &&
      parsed.origin !== policy.allowedLoopbackOrigin
    )
      return refuse(
        "authority-unverified",
        `unexpected loopback redirect origin ${parsed.origin}`,
      );
    return ok(parsed);
  }
  if (parsed.protocol !== "https:")
    return refuse(
      "authority-unverified",
      `refusing non-HTTPS publisher URL: ${raw}`,
    );
  if (LOOPBACK.test(parsed.hostname) || PRIVATE_HOST.test(parsed.hostname))
    return refuse(
      "authority-unverified",
      `refusing private or loopback publisher host: ${parsed.hostname}`,
    );
  if (
    policy.allowedHosts !== undefined &&
    !policy.allowedHosts.some((rule) => matchesHostRule(parsed.hostname, rule))
  )
    return refuse(
      "authority-unverified",
      `unexpected download host ${parsed.hostname}`,
    );
  return ok(parsed);
}

/** Resolves and validates one HTTP redirect response against `hopPolicy`. */
function nextRedirectUrl(
  response: Response,
  current: URL,
  hopPolicy: UrlPolicy,
  what: string,
): Outcome<URL> {
  const location = response.headers.get("location");
  if (location === null || location.trim() === "")
    return refuse(
      "authority-unverified",
      `${what} returned redirect ${response.status} without a Location header`,
    );
  if (!URL.canParse(location, current.toString()))
    return refuse(
      "authority-unverified",
      `${what} returned an invalid redirect Location`,
    );
  return validateUrl(new URL(location, current).toString(), hopPolicy);
}

/** Executes `fetch` with manual redirect handling so every redirect hop is re-validated. */
async function fetchValidated(
  rawUrl: string,
  policy: UrlPolicy,
  timeoutMs: number,
  what: string,
): Promise<Outcome<Response>> {
  const initial = validateUrl(rawUrl, policy);
  if (!initial.ok) return initial;
  const hopPolicy: UrlPolicy = {
    allowLoopback: policy.allowLoopback,
    allowedHosts:
      policy.allowedHosts ??
      (LOOPBACK.test(initial.value.hostname) ? [] : [initial.value.hostname]),
    allowedLoopbackOrigin: LOOPBACK.test(initial.value.hostname)
      ? initial.value.origin
      : undefined,
  };
  let current = initial.value;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    let response: Response;
    try {
      response = await fetch(current, {
        redirect: "manual",
        headers: { "user-agent": "jig-harness-client-updater" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return refuse(
        "dependency-unavailable",
        `failed to fetch ${what} (${errorName(error)})`,
      );
    }
    if (!REDIRECT_STATUSES.has(response.status)) return ok(response);
    await response.body?.cancel();
    const next = nextRedirectUrl(response, current, hopPolicy, what);
    if (!next.ok) return next;
    current = next.value;
  }
  return refuse("authority-unverified", `${what} exceeded redirect limit`);
}

/** Fetches a small metadata or signature payload into memory with size and time bounds. */
export async function fetchBytes(
  rawUrl: string,
  allowLoopback: boolean,
  timeoutMs: number,
  what: string,
  allowedHosts?: readonly string[],
): Promise<Outcome<Buffer>> {
  const fetched = await fetchValidated(
    rawUrl,
    { allowLoopback, allowedHosts },
    timeoutMs,
    what,
  );
  if (!fetched.ok) return fetched;
  const response = fetched.value;
  try {
    if (!response.ok)
      return refuse(
        "dependency-unavailable",
        `failed to fetch ${what} (HTTP ${response.status})`,
      );
    const reader = response.body?.getReader();
    if (reader === undefined)
      return refuse("dependency-unavailable", `${what} response had no body`);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TEXT_BYTES) {
        await reader.cancel();
        return refuse(
          "authority-unverified",
          `${what} exceeded ${MAX_TEXT_BYTES} bytes`,
        );
      }
      chunks.push(value);
    }
    return ok(Buffer.concat(chunks));
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `failed to fetch ${what} (${errorName(error)})`,
    );
  }
}

/** Copies a fetch response body stream into an already-opened file descriptor. */
async function writeResponseStream(
  reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<unknown>;
  },
  fd: number,
  what: string,
  maxBytes: number,
): Promise<Outcome<number>> {
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) return ok(total);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return refuse(
        "authority-unverified",
        `${what} exceeded maximum download size`,
      );
    }
    let written = 0;
    while (written < value.byteLength)
      written += writeSync(fd, value, written, value.byteLength - written);
  }
}

/** Streams a binary or archive directly to `destPath`, verifying declared content-length when sent. */
export async function streamDownload(
  rawUrl: string,
  destPath: string,
  allowLoopback: boolean,
  timeoutMs: number,
  what: string,
  allowedHosts?: readonly string[],
  maxBytes = MAX_DOWNLOAD_BYTES,
): Promise<Outcome<number>> {
  const fetched = await fetchValidated(
    rawUrl,
    { allowLoopback, allowedHosts },
    timeoutMs,
    what,
  );
  if (!fetched.ok) return fetched;
  const response = fetched.value;
  let fd: number | undefined;
  try {
    if (!response.ok)
      return refuse(
        "dependency-unavailable",
        `failed to download ${what} (HTTP ${response.status})`,
      );
    const declared = response.headers.get("content-length");
    const expectedLen =
      declared !== null && /^\d+$/.test(declared)
        ? Number(declared)
        : undefined;
    if (expectedLen !== undefined && expectedLen > maxBytes)
      return refuse(
        "authority-unverified",
        `${what} exceeds maximum size (${expectedLen} bytes)`,
      );
    const reader = response.body?.getReader();
    if (reader === undefined)
      return refuse("dependency-unavailable", `${what} download had no body`);
    fd = openSync(destPath, "wx", 0o600);
    const written = await writeResponseStream(reader, fd, what, maxBytes);
    if (!written.ok) return written;
    if (expectedLen !== undefined && written.value !== expectedLen)
      return refuse(
        "dependency-unavailable",
        `truncated download for ${what} (${written.value} of ${expectedLen} bytes)`,
      );
    fsyncSync(fd);
    return ok(written.value);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `interrupted download for ${what} (${errorName(error)})`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
