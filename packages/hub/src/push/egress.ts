// Scope: strict SSRF / egress validation and DNS pinning for browser-supplied
// Web Push endpoints. Enforces HTTPS only, forbids credentials, rejects
// loopback, private, CGNAT/Tailscale, link-local, cloud metadata and reserved
// IPv4/IPv6 addresses both syntactically and after DNS resolution, and returns
// the pinned IP so the outbound TLS socket never performs a second lookup.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_ENDPOINT_LENGTH = 2048;
const DEFAULT_DNS_TIMEOUT_MS = 5_000;

/** Built-in push service destinations used by Safari, Chrome/Chromium, Firefox,
 * and Edge. Additional operator-authorized hosts may be supplied via
 * `allowedHosts` (exact host or `*.suffix`). */
const DEFAULT_ALLOWED_PUSH_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "*.push.apple.com",
  "*.push.services.mozilla.com",
  "*.notify.windows.com",
  "*.push.microsoft.com",
];

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookup = (
  hostname: string,
) => Promise<readonly ResolvedAddress[]>;

export interface ParsedPushEndpoint {
  readonly url: URL;
  readonly origin: string;
  readonly hostname: string;
  readonly port: number;
}

export type PinEndpointResult =
  | ({
      readonly ok: true;
      readonly address: string;
      readonly family: 4 | 6;
    } & ParsedPushEndpoint)
  | { readonly ok: false; readonly reason: string };

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".localdomain",
] as const;

/** Blocked IPv4 CIDR ranges encoded as [baseUint32, maskUint32]. */
const BLOCKED_IPV4_CIDRS: readonly (readonly [number, number])[] = [
  [0x0000_0000, 0xff00_0000], // 0.0.0.0/8 unspecified
  [0x0a00_0000, 0xff00_0000], // 10.0.0.0/8 RFC 1918
  [0x6440_0000, 0xffc0_0000], // 100.64.0.0/10 CGNAT / Tailscale
  [0x7f00_0000, 0xff00_0000], // 127.0.0.0/8 loopback
  [0xa9fe_0000, 0xffff_0000], // 169.254.0.0/16 link-local & cloud metadata
  [0xac10_0000, 0xfff0_0000], // 172.16.0.0/12 RFC 1918
  [0xc000_0000, 0xffff_ff00], // 192.0.0.0/24 IETF protocol
  [0xc0a8_0000, 0xffff_0000], // 192.168.0.0/16 RFC 1918
  [0xc612_0000, 0xfffe_0000], // 198.18.0.0/15 benchmark
  [0xe000_0000, 0xe000_0000], // 224.0.0.0/3 multicast + reserved + broadcast
];

function parseIpv4Uint32(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isBlockedIpv4(ip: string): boolean {
  const addr = parseIpv4Uint32(ip);
  if (addr === undefined) return true;
  return BLOCKED_IPV4_CIDRS.some(
    ([base, mask]) => (addr & mask) >>> 0 === base,
  );
}

function normalizeIpv4Tail(ip: string): string | undefined {
  const lastColon = ip.lastIndexOf(":");
  if (lastColon === -1 || !ip.slice(lastColon + 1).includes(".")) return ip;
  const addr = parseIpv4Uint32(ip.slice(lastColon + 1));
  if (addr === undefined) return undefined;
  const hi = ((addr >>> 16) & 0xffff).toString(16);
  const lo = (addr & 0xffff).toString(16);
  return `${ip.slice(0, lastColon)}:${hi}:${lo}`;
}

function expandIpv6Halves(ip: string): readonly string[] | undefined {
  const halves = ip.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  const validCount = halves.length === 1 ? missing === 0 : missing >= 1;
  if (!validCount) return undefined;
  return [...left, ...Array.from({ length: missing }, () => "0"), ...right];
}

function parseIpv6Groups(raw: string): readonly number[] | undefined {
  if (raw.includes("%")) return undefined;
  const normalized = normalizeIpv4Tail(raw.toLowerCase());
  if (!normalized) return undefined;
  const parts = expandIpv6Halves(normalized);
  if (parts?.length !== 8) return undefined;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function embeddedIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isIpv4EmbeddedBlocked(g: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const low4Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  if (low4Zero && g4 === 0 && g5 === 0xffff)
    return isBlockedIpv4(embeddedIpv4(g6, g7));
  if (low4Zero && g4 === 0xffff && g5 === 0)
    return isBlockedIpv4(embeddedIpv4(g6, g7));
  if (g0 === 0x2002) return isBlockedIpv4(embeddedIpv4(g1, g2));
  return false;
}

function isBlockedIpv6Prefix(g: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0] = g;
  // ::/96 holds ::, ::1 and the deprecated IPv4-compatible form (::a.b.c.d).
  if ((g0 | g1 | g2 | g3 | g4 | g5) === 0) return true;
  if (g0 === 0x0064 && g1 === 0xff9b) return true; // NAT64
  if (g0 === 0x0100 && (g1 | g2 | g3) === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && g1 === 0) return true; // Teredo
  if ((g0 & 0xfe00) === 0xfc00) return true; // ULA / Tailscale / EC2 IPv6 metadata
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local
  return (g0 & 0xff00) === 0xff00; // multicast
}

function isBlockedIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return true;
  return isBlockedIpv6Prefix(groups) || isIpv4EmbeddedBlocked(groups);
}

/** True when `ip` is not a globally routable unicast address. */
export function isBlockedIp(ip: string): boolean {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const version = isIP(bare);
  if (version === 4) return isBlockedIpv4(bare);
  if (version === 6) return isBlockedIpv6(bare);
  return true;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2e) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = stripTrailingDots(hostname.toLowerCase());
  if (!normalized || normalized === "localhost") return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function matchesHostRule(hostname: string, rule: string): boolean {
  const normalized = stripTrailingDots(rule.trim().toLowerCase());
  if (!normalized) return false;
  if (normalized.startsWith("*.")) {
    const suffix = normalized.slice(1); // includes leading "."
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return hostname === normalized;
}

/** Whether `hostname` matches the built-in browser push service allowlist or an
 * operator-configured `allowedHosts` rule. */
function isAllowedPushHost(
  hostname: string,
  extraAllowedHosts: readonly string[] = [],
): boolean {
  const normalized = stripTrailingDots(hostname.toLowerCase());
  if (!normalized || isIP(normalized) !== 0 || isBlockedHostname(normalized))
    return false;
  const rules =
    extraAllowedHosts.length > 0
      ? [...DEFAULT_ALLOWED_PUSH_HOSTS, ...extraAllowedHosts]
      : DEFAULT_ALLOWED_PUSH_HOSTS;
  return rules.some((rule) => matchesHostRule(normalized, rule));
}

function isHostPermitted(
  bareHost: string,
  allowUnsafe: boolean,
  allowedHosts?: readonly string[],
): boolean {
  if (allowUnsafe) return true;
  if (isIP(bareHost) !== 0) return false;
  return isAllowedPushHost(bareHost, allowedHosts);
}

/** Canonical outbound endpoint key (scheme + host + port + path + query, no fragment). */
export function canonicalPushEndpoint(parsed: ParsedPushEndpoint): string {
  return `${parsed.origin}${parsed.url.pathname}${parsed.url.search}`;
}

function validPort(portText: string, anyPort: boolean): number | undefined {
  const port = portText === "" ? 443 : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return anyPort || port === 443 ? port : undefined;
}

/** Syntactically validates a browser push endpoint URL before DNS lookup.
 * `anyPort` lifts only the rule that the port is 443: company sign-in sets it,
 * because an identity provider may listen elsewhere. */
export function parsePushEndpoint(
  raw: string,
  allowUnsafeLocalForTest = false,
  allowedHosts?: readonly string[],
  anyPort = false,
): ParsedPushEndpoint | undefined {
  const wellFormed =
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= MAX_ENDPOINT_LENGTH &&
    raw.trim() === raw &&
    !hasControlChars(raw) &&
    URL.canParse(raw);
  if (!wellFormed) return undefined;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "")
    return undefined;
  const port = validPort(url.port, allowUnsafeLocalForTest || anyPort);
  if (!url.hostname || port === undefined) return undefined;
  const hostname = stripBrackets(url.hostname);
  if (!isHostPermitted(hostname, allowUnsafeLocalForTest, allowedHosts))
    return undefined;
  return { url, origin: url.origin, hostname, port };
}

const systemDnsLookup: DnsLookup = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records
    .filter(
      (entry): entry is { address: string; family: 4 | 6 } =>
        entry.family === 4 || entry.family === 6,
    )
    .map(({ address, family }) => ({ address, family }));
};

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        reject(new DOMException("DNS timeout", "TimeoutError"));
      },
      Math.max(1, timeoutMs),
    );
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function lookupSafeAddress(
  hostname: string,
  lookup: DnsLookup,
  allowUnsafe: boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<
  | { readonly ok: true; readonly address: string; readonly family: 4 | 6 }
  | { readonly ok: false; readonly reason: string }
> {
  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await raceWithTimeout(lookup(hostname), timeoutMs, signal);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      return { ok: false, reason: "dns-aborted" };
    if (error instanceof DOMException && error.name === "TimeoutError")
      return { ok: false, reason: "dns-timeout" };
    return { ok: false, reason: "dns-failed" };
  }
  const chosen = resolved[0];
  if (!chosen) return { ok: false, reason: "dns-empty" };
  if (!allowUnsafe && resolved.some((entry) => isBlockedIp(entry.address)))
    return { ok: false, reason: "blocked-ip" };
  return { ok: true, address: chosen.address, family: chosen.family };
}

/** Validates syntax, enforces the push-service host allowlist, resolves DNS
 * under a strict timeout/cancellation bound, verifies EVERY resolved IP against
 * the egress blocklist, and returns one pinned IP address for the socket. */
export async function resolveAndPinPushEndpoint(
  raw: string,
  options: {
    readonly lookup?: DnsLookup;
    readonly allowedHosts?: readonly string[];
    /** Accept a port other than 443; every other check stays. */
    readonly anyPort?: boolean;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly allowUnsafeLocalForTest?: boolean;
  } = {},
): Promise<PinEndpointResult> {
  const allowUnsafe = options.allowUnsafeLocalForTest === true;
  const parsed = parsePushEndpoint(
    raw,
    allowUnsafe,
    options.allowedHosts,
    options.anyPort,
  );
  if (!parsed) return { ok: false, reason: "invalid-endpoint" };

  const ipVersion = isIP(parsed.hostname);
  if (ipVersion === 4 || ipVersion === 6) {
    return !allowUnsafe && isBlockedIp(parsed.hostname)
      ? { ok: false, reason: "blocked-ip" }
      : { ok: true, ...parsed, address: parsed.hostname, family: ipVersion };
  }

  const pinned = await lookupSafeAddress(
    parsed.hostname,
    options.lookup ?? systemDnsLookup,
    allowUnsafe,
    options.timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS,
    options.signal,
  );
  return pinned.ok ? { ...pinned, ...parsed } : pinned;
}
