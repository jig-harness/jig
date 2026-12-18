/**
 * A provider account in the machine file: an entry of `kind: provider`, which
 * bills a model provider with the host's own key rather than a vendor's
 * subscription (design/provider-accounts.md).
 *
 * ```yaml
 * credential_command: [op, read, --no-newline]   # the reference is appended as one last argument
 * credential_timeout: 10s
 * credential_env: [OP_SERVICE_ACCOUNT_TOKEN]     # the host's variables the command needs; no pass carries them
 * provider_hosts:                                # hosts a base URL may name beyond the provider's own
 *   openrouter: [llm-proxy.internal.example]
 * accounts:
 *   - name: router
 *     kind: provider
 *     harness: claude-code                       # or codex, or opencode
 *     provider: openrouter
 *     base_url: https://openrouter.ai/api
 *     credential: op://Jig/router/credential     # a reference, never the key
 *     billing: pay-per-token                     # or flat-rate, which has no spend_cap
 *     spend_cap: {daily: "20.00", per_run: "2.50", timezone: Europe/Amsterdam}
 *     models: [{id: some-model, price: {input: "3.00", output: "15.00"}}]
 *     stages: [rearm]
 * ```
 *
 * The entry has no `vendor` and no `identity`: its harness names the program
 * (and so the vendor type the launch code uses), and its identity is
 * derived, `provider:<provider>:<fingerprint>`, the fingerprint being the
 * first 12 hexadecimal characters of the SHA-256 of the credential reference
 * and the base URL (empty when the entry names none) joined by a newline.
 *
 * A credential is a reference: a scheme, `://` and a path with no
 * whitespace (`op://Vault/item/field`), which nothing in it may make look
 * like a credential to `shared/credentials.ts`. Anything else is refused
 * with its value withheld, so a key pasted where the reference belongs
 * never reaches a reason, a receipt or a log.
 *
 * `billing: pay-per-token` (the default) requires `spend_cap.daily`; a
 * `flat-rate` plan has no spend cap, since its own usage windows bound it
 * through the account's wall and `max_per_account`, as a subscription's do.
 *
 * A provider account is admitted only where the routing table has a route
 * for its harness and provider (`provider-environment.ts`); any other pair
 * is parsed and reported, and never admitted. `PROVIDER_ADMISSION_HOLD` holds
 * every provider account back while it names a reason, and names none. A
 * pay-per-token account's spend cap is enforced at admission
 * (`provider-spend.ts`), so such an account is admitted only within its cap.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { MODEL_TOKEN_PATTERN } from "../../skills/do-item/scripts/lib/routing-fields.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { maskCredentialShapes } from "../../shared/credentials.ts";
import { ok } from "../../shared/outcome.ts";
import { isTimeZone } from "../../shared/time.ts";
import { accountName, slotsAndStages } from "./account-fields.ts";
import {
  isRelativeCommandPath,
  RELATIVE_COMMAND,
} from "./credential-command.ts";
import { credentialEnvNames } from "./credential-env.ts";
import { defaultRouteRefusal } from "./provider-default-route.ts";
import { duration } from "../../shared/duration.ts";
import type { MachineAccount } from "./machine-config.ts";
import {
  type Checked,
  each,
  invalid,
  list,
  only,
  path,
  text,
} from "./machine-values.ts";
import {
  compatibleRoute,
  type Harness,
  isLoopbackHost,
  PROVIDER_PROFILE_HOSTS,
  type ProviderProtocol,
  HARNESS_VENDOR,
  unroutedProvider,
} from "./provider-environment.ts";
import { hasRedirectGuard } from "./provider-forwarder.ts";
import { microsOf } from "../../shared/outbound/provider-money.ts";

/**
 * Why every provider account is held back from admission, for pay-per-token
 * and flat-rate accounts alike; `null` holds none back. The one place a
 * release that must stop provider launches says so.
 */
export const PROVIDER_ADMISSION_HOLD: string | null = null;

let admissionHold: string | null = PROVIDER_ADMISSION_HOLD;

/**
 * Set the hold this process admits under, returning what restores the one in
 * force before: the seam the admission tests lift it with, to exercise what
 * stands behind it. Nothing outside a test calls it.
 */
export function setProviderAdmissionHold(reason: string | null): () => void {
  const before = admissionHold;
  admissionHold = reason;
  return () => {
    admissionHold = before;
  };
}

/**
 * Why `account` is held back from every launch; `null` when it is not. A
 * provider account whose harness has no route to its provider in the
 * routing table (`provider-environment.ts`) is never admitted, whatever the
 * hold: its launch could not authenticate, or would authenticate the wrong
 * way.
 */
export function providerHold(
  account: Pick<MachineAccount, "configDir" | "provider">,
): string | null {
  const provider = account.provider;
  if (provider === undefined) return null;
  const unrouted = unroutedProvider(
    provider.harness,
    provider.provider,
    provider.protocol,
  );
  if (unrouted !== null) return `configured, not admitted: ${unrouted}`;
  if (admissionHold !== null)
    return `configured, not admitted: ${admissionHold}`;
  if (provider.protocol !== undefined)
    return pinnedProfileHold(provider, account.configDir);
  if (provider.baseUrl !== null) {
    if (provider.harness !== "claude-code") return null;
    const refusal = defaultRouteRefusal(
      provider.harness,
      account.configDir,
      () =>
        "settings.json env.ANTHROPIC_BASE_URL overrides the redirect-guarded endpoint",
      provider.baseUrl,
    );
    return refusal === null ? null : `configured, not admitted: ${refusal}`;
  }
  if (DEFAULT_ENDPOINT_PROVIDER[provider.harness] !== provider.provider)
    return null;
  const refusal = defaultRouteRefusal(
    provider.harness,
    account.configDir,
    (value, setting) =>
      endpointUrl(
        value,
        setting,
        provider.provider,
        provider.extraRouteHosts ?? [],
      ).ok
        ? null
        : `${setting} does not name a permitted endpoint; use the provider's own host or one in provider_hosts.${provider.provider}`,
  );
  return refusal === null ? null : `configured, not admitted: ${refusal}`;
}

function pinnedProfileHold(
  provider: ProviderAccount,
  configDir: string,
): string | null {
  const endpoint = provider.baseUrl;
  if (endpoint === null)
    return "configured, not admitted: a compatible profile requires an explicit endpoint";
  if (!hasRedirectGuard(provider.harness, provider.protocol))
    return "configured, not admitted: a compatible provider profile is held until its harness request path refuses cross-host redirects";
  const refusal = defaultRouteRefusal(
    provider.harness,
    configDir,
    (value, setting) =>
      value === endpoint
        ? null
        : `${setting} differs from the profile's pinned endpoint`,
    endpoint,
  );
  return refusal === null ? null : `configured, not admitted: ${refusal}`;
}

/**
 * Why a provider account runs no interactive session: its stage's output is
 * redacted for the credential as it streams, so the harness's terminal
 * interface would lose its terminal. `null` for a headless stage, or a
 * subscription account.
 */
export function interactiveProviderRefusal(
  account: Pick<MachineAccount, "provider">,
  interactive: boolean,
): string | null {
  return account.provider !== undefined && interactive
    ? "configured, not admitted for an interactive session: a provider account's output is redacted as it streams, so its sessions run headless only"
    : null;
}

/** How a provider account is billed. */
export type Billing = "pay-per-token" | "flat-rate";

/** One model an account may run, with what it costs where the provider reports no cost. */
export interface ProviderModel {
  id: string;
  /** Decimal US dollars per million tokens. */
  price?: { input: string; output: string };
}

/** The machine-file fields of a provider account (`kind: provider`). */
export interface ProviderAccount {
  harness: Harness;
  protocol?: ProviderProtocol;
  /** The provider it bills, as a repository's allow list spells it. */
  provider: string;
  /** Where the harness sends its requests; `null` for the program's own default. */
  baseUrl: string | null;
  /** Allowed hosts pinned by a compatible profile, lower-cased. */
  allowedHosts?: readonly string[];
  /** Extra machine-approved hosts for a built-in provider (`provider_hosts`). */
  extraRouteHosts?: readonly string[];
  /** The credential reference, never the credential. */
  credential: string;
  billing: Billing;
  /** Decimal US dollars as strings; `null` for a flat-rate plan. */
  spendCap: { daily: string; perRun: string | null; timezone: string } | null;
  /** The account's default model, where configured. */
  model?: string;
  /** The model's context window in tokens, where configured (`accounts[].context_window`). */
  contextWindow?: number;
  /** The models it may run; `null` for any model the harness accepts. */
  models: ProviderModel[] | null;
}

/** The machine file's settings every provider account reads. */
export interface CredentialSettings {
  /** The argument list that prints a credential for a reference appended as its last argument; `null` when the file names none. */
  credentialCommand: string[] | null;
  credentialTimeoutMs: number;
  /** The host's variables the command runs with beside its base (`credential_env`), which no pass carries. */
  credentialEnv: string[];
  /** Hosts a base URL may name for each provider beyond the provider's own, lower-cased. */
  providerHosts: Record<string, string[]>;
  providerProfiles?: Record<string, ProviderProfile>;
}

const DEFAULT_CREDENTIAL_TIMEOUT_MS = 10_000;

/** A provider's name, and a repository allow list's entry. */
export const PROVIDER_NAME = /^[a-z][a-z0-9-]*$/;

/** Every host `provider` is permitted to contact across initial requests and redirects, lower-cased. */
export function providerAllowedHosts(
  provider: Pick<
    ProviderAccount,
    "provider" | "protocol" | "allowedHosts" | "extraRouteHosts"
  >,
): readonly string[] {
  if (provider.protocol !== undefined)
    return [...(provider.allowedHosts ?? [])];
  return [
    ...new Set([
      ...ownEntry(PROVIDER_PROFILE_HOSTS, provider.provider),
      ...(provider.extraRouteHosts ?? []),
    ]),
  ];
}

/**
 * The provider each harness program reaches when no endpoint is set; `null`
 * for OpenCode, which reaches many, so its account always names the base URL
 * its provider pin holds it to.
 */
const DEFAULT_ENDPOINT_PROVIDER: Record<Harness, string | null> = {
  "claude-code": "anthropic",
  codex: "openai",
  opencode: null,
};

/** Whether `value` holds a backslash, a space or a control character: what a plain URL never carries. */
function hasRefusedCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || character === "\\") return true;
  }
  return false;
}

/** The list `table` holds for `key` itself, never one an object inherits (`constructor`). */
function ownEntry(
  table: Record<string, readonly string[]>,
  key: string,
): readonly string[] {
  return Object.hasOwn(table, key) ? (table[key] ?? []) : [];
}

const PROVIDER_KEYS = [
  "name",
  "kind",
  "harness",
  "provider",
  "base_url",
  "credential",
  "billing",
  "spend_cap",
  "model",
  "context_window",
  "models",
  "config_dir",
  "max_per_account",
  "reserve_for_workers",
  "stages",
  "stage_caps",
  "tiers",
  "pass_timeout",
  "escalate_repairs",
];
const SPEND_CAP_KEYS = ["daily", "per_run", "timezone"];

/** A credential reference: a scheme, `://` and a path without whitespace. */
const REFERENCE = /^[a-z][a-z0-9+.-]*:\/\/[^\s\0]+$/;
const LONGEST_REFERENCE = 1024;

/** A provider account's identity, from its reference and base URL. */
export function providerIdentity(
  provider: string,
  reference: string,
  baseUrl: string | null,
): string {
  const digest = createHash("sha256")
    .update(`${reference}\n${baseUrl ?? ""}`)
    .digest("hex");
  return `provider:${provider}:${digest.slice(0, 12)}`;
}

/** Whether `reference` is a credential reference and nothing in it reads as a credential. */
function isCredentialReference(reference: string): boolean {
  return (
    reference.length <= LONGEST_REFERENCE &&
    REFERENCE.test(reference) &&
    maskCredentialShapes(reference, "\u0000") === reference
  );
}

/** `credential_command`: its argument list, its first word a bare name or an absolute path; `null` when unset. */
function credentialCommandOf(raw: unknown): Checked<string[] | null> {
  if (raw === undefined || raw === null) return ok(null);
  if (!Array.isArray(raw) || raw.length === 0)
    return invalid(
      "credential_command must be a nonempty list of arguments, run without a shell",
    );
  const words = each(raw, (word, i) =>
    typeof word === "string" && word !== "" && !/[\0\r\n]/.test(word)
      ? ok(word)
      : invalid(`credential_command[${i}] must be a nonempty string`),
  );
  if (!words.ok) return words;
  return isRelativeCommandPath(words.value[0] ?? "")
    ? invalid(RELATIVE_COMMAND)
    : words;
}

/** The `credential_command`, `credential_timeout`, `credential_env` and `provider_hosts` settings. */
export function credentialSettings(
  top: Record<string, unknown>,
): Checked<CredentialSettings> {
  const command = credentialCommandOf(top.credential_command);
  if (!command.ok) return command;
  const credentialCommand = command.value;
  const timeout =
    top.credential_timeout === undefined || top.credential_timeout === null
      ? ok(DEFAULT_CREDENTIAL_TIMEOUT_MS)
      : duration(top.credential_timeout, "credential_timeout");
  if (!timeout.ok) return timeout;
  if (timeout.value <= 0)
    return invalid("credential_timeout must be longer than 0s");
  const hosts = providerHosts(top.provider_hosts);
  if (!hosts.ok) return hosts;
  const profiles = providerProfiles(top.provider_profiles);
  if (!profiles.ok) return profiles;
  const env = credentialEnvNames(
    top.credential_env,
    isMapping(top.process) ? top.process.env_keep : undefined,
  );
  if (!env.ok) return env;
  return ok({
    credentialCommand,
    credentialTimeoutMs: timeout.value,
    credentialEnv: env.value,
    providerHosts: hosts.value,
    ...(profiles.value === undefined
      ? {}
      : { providerProfiles: profiles.value }),
  });
}

function providerHosts(value: unknown): Checked<Record<string, string[]>> {
  if (value === undefined || value === null) return ok({});
  if (!isMapping(value)) return invalid("provider_hosts must be a mapping");
  const out: Record<string, string[]> = {};
  for (const [provider, hosts] of Object.entries(value)) {
    const where = `provider_hosts.${provider}`;
    if (!PROVIDER_NAME.test(provider))
      return invalid(
        `${where} must name a provider in lowercase letters, digits and dashes`,
      );
    const names = hostNames(hosts, where);
    if (!names.ok) return names;
    out[provider] = names.value;
  }
  return ok(out);
}

function hostNames(hosts: unknown, where: string): Checked<string[]> {
  if (!Array.isArray(hosts)) return invalid(`${where} must list host names`);
  return each(hosts, (host, i) => {
    const bad = invalid(
      `${where}[${i}] must be a bare host name, with no scheme, port or path`,
    );
    if (typeof host !== "string" || !/^[A-Za-z0-9.:[\]-]+$/.test(host))
      return bad;
    // The same canonical form the URL check compares against (`URL.hostname`): a port, or a spelling the URL parser rewrites, is refused rather than silently never matching.
    if (!URL.canParse(`https://${host}`)) return bad;
    const parsed = new URL(`https://${host}`);
    return parsed.port === "" && parsed.hostname === host.toLowerCase()
      ? ok(parsed.hostname)
      : bad;
  });
}

interface ProviderProfile {
  protocol: ProviderProtocol;
  harness: Harness;
  hosts: readonly string[];
}

function providerProfiles(
  value: unknown,
): Checked<Record<string, ProviderProfile> | undefined> {
  if (value === undefined) return ok(undefined);
  if (!isMapping(value)) return invalid("provider_profiles must be a mapping");
  const profiles: Record<string, ProviderProfile> = Object.create(null);
  for (const [name, profile] of Object.entries(value)) {
    const where = `provider_profiles.${name}`;
    if (
      !PROVIDER_NAME.test(name) ||
      Object.hasOwn(PROVIDER_PROFILE_HOSTS, name)
    )
      return invalid(
        `${where} must name a new provider in lowercase letters, digits and dashes`,
      );
    const parsed = readProviderProfile(profile, where);
    if (!parsed.ok) return parsed;
    profiles[name] = parsed.value;
  }
  return ok(profiles);
}

function readProviderProfile(
  profile: unknown,
  where: string,
): Checked<ProviderProfile> {
  if (!isMapping(profile)) return invalid(`${where} must be a mapping`);
  const keys = only(
    profile,
    ["protocol", "credential_env", "allowed_hosts"],
    where,
  );
  if (!keys.ok) return keys;
  const route = compatibleRoute(profile.protocol);
  if (route === null)
    return invalid(
      `${where}.protocol must be anthropic-messages or openai-responses`,
    );
  if (profile.credential_env !== route.route.credential)
    return invalid(
      `${where}.credential_env must be ${route.route.credential} for its protocol`,
    );
  const hosts = hostNames(profile.allowed_hosts, `${where}.allowed_hosts`);
  if (!hosts.ok) return hosts;
  if (hosts.value.length === 0)
    return invalid(`${where}.allowed_hosts must list at least one host`);
  return ok({
    protocol: profile.protocol as ProviderProtocol,
    harness: route.harness,
    hosts: hosts.value,
  });
}

/** Why a parsed base URL's form is refused: credentials, a query, or a scheme other than `https:` (`http:` only on loopback); `null` when it is not. */
function urlFormRefusal(url: URL, where: string): string | null {
  if (url.username !== "" || url.password !== "")
    return `${where} must carry no user name or password (its value is withheld)`;
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(url.href))
    return `${where} must carry no query or fragment (its value is withheld)`;
  // One accepted path form: a percent escape is refused outright, so nothing can decode (once or nested) into a credential shape the check below never saw.
  if (url.pathname.includes("%"))
    return `${where} must carry a path with no percent escapes (its value is withheld)`;
  if (maskCredentialShapes(url.pathname, "\u0000") !== url.pathname)
    return `${where} must carry no credential-shaped value in its path (its value is withheld)`;
  const loopbackHttp =
    url.protocol === "http:" && isLoopbackHost(url.hostname.toLowerCase());
  return url.protocol === "https:" || loopbackHttp
    ? null
    : `${where} must be an https:// URL (plain http:// only on a loopback address)`;
}

/** Parse the raw base URL string before `URL` normalizes whitespace or control characters. */
function parseRawBaseUrl(value: unknown, where: string): Checked<string> {
  // The value as written is checked before `text` trims it: a leading or trailing space or control character is refused like one inside.
  if (typeof value === "string" && hasRefusedCharacter(value))
    return invalid(
      `${where} must be a plain URL with no backslash, space or control character (its value is withheld)`,
    );
  if (typeof value === "string" && value !== value.trim())
    return invalid(
      `${where} must be a plain URL with no leading or trailing space (its value is withheld)`,
    );
  const raw = text(value, where);
  if (!raw.ok) return raw;
  return URL.canParse(raw.value)
    ? raw
    : invalid(`${where} must be an absolute URL`);
}

/** Why the base URL as written (before `URL` normalizes dot segments or empty credentials) is refused; `null` when it is not. */
function writtenBaseUrlRefusal(rawValue: string, where: string): string | null {
  // The path as written is checked before the URL parser normalizes it: a dot segment or an escaped dot could otherwise remove text the checks below never see.
  // Only a plain form is accepted: the URL parser also reads a backslash as a separator and drops tabs and line breaks, which would hide a path segment from these checks.
  const written = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]+)(\/[^?#\\]*)?$/i.exec(
    rawValue.split(/[?#]/)[0] ?? "",
  );
  if (written === null)
    return `${where} must be a plain URL with no backslash, space or control character (its value is withheld)`;
  // URL normalizes an empty username/password away, so catch those raw authority forms before it does.
  if (written[1]?.startsWith("@") || written[1]?.startsWith(":@"))
    return `${where} must carry no user name or password (its value is withheld)`;
  const writtenPath = written[2] ?? "";
  if (
    /%/.test(writtenPath) ||
    writtenPath.split("/").some((part) => part === "." || part === "..")
  )
    return `${where} must carry a path with no percent escapes or dot segments (its value is withheld)`;
  if (maskCredentialShapes(writtenPath, "\u0000") !== writtenPath)
    return `${where} must carry no credential-shaped value in its path (its value is withheld)`;
  return null;
}

/**
 * The base URL, canonical, or why it is refused: `https:` (or `http:` on a
 * loopback host), with no user name, password, query or fragment, on a host
 * the provider's own API answers on or `provider_hosts` names for it. A
 * loopback or private-network host is never a provider's own, so it needs
 * `provider_hosts` too.
 */
function baseUrl(
  value: unknown,
  where: string,
  provider: string,
  settings: CredentialSettings,
  harness: Harness,
): Checked<string | null> {
  const profile = settings.providerProfiles?.[provider];
  if (profile !== undefined) {
    if (profile.harness !== harness)
      return invalid(
        `${where} cannot use ${profile.protocol} on ${harness}; use ${profile.harness}`,
      );
    return endpointUrl(
      value,
      where,
      provider,
      profile.hosts,
      `provider_profiles.${provider}.allowed_hosts`,
    );
  }
  if (value === undefined || value === null) {
    // An omitted endpoint is the harness program's own default, which only a known pairing verifies.
    const own = DEFAULT_ENDPOINT_PROVIDER[harness];
    if (own === provider) return ok(null);
    return invalid(
      own === null
        ? `${where} is required on ${harness}: it reaches many providers, and its launch is held to the endpoint its account names`
        : `${where} is required for ${provider} on ${harness}: only ${own} is that harness's own default endpoint`,
    );
  }
  return endpointUrl(
    value,
    where,
    provider,
    ownEntry(settings.providerHosts, provider),
  );
}

/** The endpoint rule shared by explicit machine URLs and account settings. */
function endpointUrl(
  value: unknown,
  where: string,
  provider: string,
  extraHosts: readonly string[],
  pin = `provider_hosts.${provider}`,
): Checked<string> {
  const raw = parseRawBaseUrl(value, where);
  if (!raw.ok) return raw;
  const url = new URL(raw.value);
  const refused =
    writtenBaseUrlRefusal(raw.value, where) ?? urlFormRefusal(url, where);
  if (refused !== null) return invalid(refused);
  const host = url.hostname.toLowerCase();
  const allowed = [
    ...ownEntry(PROVIDER_PROFILE_HOSTS, provider),
    ...extraHosts,
  ];
  if (!allowed.includes(host))
    return invalid(
      `${where} names the host ${host}, which is not ${provider}'s own API; name it under ${pin} to allow it`,
    );
  // Only the root path's slash is dropped (`https://host/` is `https://host`); any other path is kept as written, since a server may tell `/api` from `/api/`.
  return ok(url.pathname === "/" ? url.origin : url.href);
}

/** Decimal US dollars written as a string; `positive` refuses zero. */
function dollars(
  value: unknown,
  where: string,
  positive: boolean,
): Checked<string> {
  if (typeof value === "number")
    return invalid(`${where} must be written as a quoted string ("20.00")`);
  if (typeof value !== "string" || !/^\d+(?:\.\d{1,6})?$/.test(value.trim()))
    return invalid(`${where} must be decimal US dollars, such as "20.00"`);
  const amount = value.trim();
  if (microsOf(amount) === null)
    return invalid(`${where} is too large to count in micro-dollars`);
  if (positive && !/[1-9]/.test(amount))
    return invalid(`${where} must be more than 0`);
  return ok(amount);
}

/** `value`, absent read as `fallback`, else what `read` makes of it. */
function optional<T>(
  value: unknown,
  fallback: T,
  read: (present: unknown) => Checked<T>,
): Checked<T> {
  return value === undefined || value === null ? ok(fallback) : read(value);
}

/** The cap's day's time zone: `UTC` when absent. */
function capZone(value: unknown, where: string): Checked<string> {
  const zone = optional(value, "UTC", (v) => text(v, where));
  if (!zone.ok) return zone;
  return isTimeZone(zone.value)
    ? zone
    : invalid(
        `${where} must be a time zone name such as Europe/Amsterdam: ${zone.value}`,
      );
}

/** A pay-per-token account's `spend_cap`: a positive `daily`, an optional positive `per_run`, a time zone. */
function payPerTokenCap(
  value: unknown,
  where: string,
): Checked<NonNullable<ProviderAccount["spendCap"]>> {
  if (!isMapping(value) || value.daily === undefined || value.daily === null)
    return invalid(
      `${where}.spend_cap.daily is required for a pay-per-token account (billing: flat-rate for a plan bounded by its own usage windows)`,
    );
  const known = only(value, SPEND_CAP_KEYS, `${where}.spend_cap`);
  if (!known.ok) return known;
  const daily = dollars(value.daily, `${where}.spend_cap.daily`, true);
  if (!daily.ok) return daily;
  const perRun = optional<string | null>(value.per_run, null, (v) =>
    dollars(v, `${where}.spend_cap.per_run`, true),
  );
  if (!perRun.ok) return perRun;
  const zone = capZone(value.timezone, `${where}.spend_cap.timezone`);
  if (!zone.ok) return zone;
  return ok({ daily: daily.value, perRun: perRun.value, timezone: zone.value });
}

function spendCap(
  value: unknown,
  where: string,
  billing: Billing,
): Checked<ProviderAccount["spendCap"]> {
  if (billing === "pay-per-token") return payPerTokenCap(value, where);
  return value === undefined || value === null
    ? ok(null)
    : invalid(
        `${where}.spend_cap is for a pay-per-token key; a flat-rate plan is bounded by its own usage windows`,
      );
}

/** A model's `price`: what its input and output cost in US dollars per million tokens. */
function price(value: unknown, at: string): Checked<ProviderModel["price"]> {
  if (!isMapping(value)) return invalid(`${at} must be a mapping`);
  const known = only(value, ["input", "output"], at);
  if (!known.ok) return known;
  const input = dollars(value.input, `${at}.input`, false);
  if (!input.ok) return input;
  const output = dollars(value.output, `${at}.output`, false);
  if (!output.ok) return output;
  return ok({ input: input.value, output: output.value });
}

/** One entry of `models`: its `id`, and its `price` where given. */
function model(entry: unknown, at: string): Checked<ProviderModel> {
  if (!isMapping(entry)) return invalid(`${at} must be a mapping`);
  const known = only(entry, ["id", "price"], at);
  if (!known.ok) return known;
  const id = text(entry.id, `${at}.id`);
  if (!id.ok) return id;
  const cost = optional<ProviderModel["price"]>(entry.price, undefined, (v) =>
    price(v, `${at}.price`),
  );
  if (!cost.ok) return cost;
  return ok(
    cost.value === undefined
      ? { id: id.value }
      : { id: id.value, price: cost.value },
  );
}

/** Match the full model, its variant-free ID, or its ID without the provider prefix. */
export function listedProviderModel(
  account: ProviderAccount,
  model: string,
): string | undefined {
  const base = model.split("#")[0] ?? model;
  const prefix = `${account.provider}/`;
  const bare = base.startsWith(prefix) ? base.slice(prefix.length) : base;
  return [model, base, bare].find((id) =>
    account.models?.some((entry) => entry.id === id),
  );
}

function defaultModel(
  value: unknown,
  where: string,
  harness: Harness,
  provider: string,
): Checked<string | undefined> {
  if (value === undefined) return ok(undefined);
  const field = `${where}.model`;
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    !MODEL_TOKEN_PATTERN.test(value)
  )
    return invalid(`${field} must be a non-empty model identifier`);
  const parseProviderModel = harnessNamed(
    HARNESS_VENDOR[harness],
  )?.parseProviderModel;
  if (parseProviderModel !== undefined) {
    const named = parseProviderModel(value);
    if (named === null)
      return invalid(
        `${field} must be <provider>/<model> with an optional #<variant>`,
      );
    if (named.provider !== provider)
      return invalid(
        `${field}'s provider prefix must match provider ${provider}`,
      );
  }
  return ok(value);
}

function contextWindow(
  value: unknown,
  where: string,
  harness: Harness,
): Checked<number | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  const field = `${where}.context_window`;
  if (
    harnessNamed(HARNESS_VENDOR[harness])?.environment
      .contextWindowVariables === undefined
  ) {
    const supported = (Object.keys(HARNESS_VENDOR) as Harness[])
      .filter(
        (name) =>
          harnessNamed(HARNESS_VENDOR[name])?.environment
            .contextWindowVariables !== undefined,
      )
      .join(", ");
    return invalid(
      `${field} is only supported on harnesses with a context-window override (${supported})`,
    );
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    return invalid(`${field} must be a positive whole number of tokens`);
  return ok(value);
}

function models(
  value: unknown,
  where: string,
): Checked<ProviderModel[] | null> {
  if (value === undefined || value === null) return ok(null);
  const raw = list(value, `${where}.models`);
  if (!raw.ok) return raw;
  return each(raw.value, (entry, i) => model(entry, `${where}.models[${i}]`));
}

function harness(value: unknown, where: string): Checked<Harness> {
  const raw = text(value, `${where}.harness`);
  if (!raw.ok) return raw;
  return Object.hasOwn(HARNESS_VENDOR, raw.value)
    ? ok(raw.value as Harness)
    : invalid(
        `${where}.harness must be a registered harness (${Object.keys(HARNESS_VENDOR).join(", ")}): ${raw.value}`,
      );
}

function billing(value: unknown, where: string): Checked<Billing> {
  if (value === undefined || value === null) return ok("pay-per-token");
  return value === "pay-per-token" || value === "flat-rate"
    ? ok(value)
    : invalid(`${where}.billing must be pay-per-token or flat-rate`);
}

function credential(value: unknown, where: string): Checked<string> {
  const refused = invalid(
    `${where}.credential must be a credential reference such as op://vault/item/field, never the credential itself (its value is withheld)`,
  );
  if (typeof value !== "string") return refused;
  const reference = value.trim();
  return isCredentialReference(reference) ? ok(reference) : refused;
}

/** The provider fields of an entry, before the account's name and slots. */
function providerFields(
  value: Record<string, unknown>,
  where: string,
  settings: CredentialSettings,
): Checked<ProviderAccount> {
  const program = harness(value.harness, where);
  if (!program.ok) return program;
  const provider = text(value.provider, `${where}.provider`);
  if (!provider.ok) return provider;
  if (!PROVIDER_NAME.test(provider.value))
    return invalid(
      `${where}.provider must be a provider's name in lowercase letters, digits and dashes: ${provider.value}`,
    );
  const url = baseUrl(
    value.base_url,
    `${where}.base_url`,
    provider.value,
    settings,
    program.value,
  );
  if (!url.ok) return url;
  const reference = credential(value.credential, where);
  if (!reference.ok) return reference;
  const billed = billing(value.billing, where);
  if (!billed.ok) return billed;
  const cap = spendCap(value.spend_cap, where, billed.value);
  if (!cap.ok) return cap;
  const chosen = defaultModel(
    value.model,
    where,
    program.value,
    provider.value,
  );
  if (!chosen.ok) return chosen;
  const windowTokens = contextWindow(
    value.context_window,
    where,
    program.value,
  );
  if (!windowTokens.ok) return windowTokens;
  if (windowTokens.value !== undefined && chosen.value === undefined)
    return invalid(`${where}.context_window requires ${where}.model`);
  const allowed = models(value.models, where);
  if (!allowed.ok) return allowed;
  return ok({
    harness: program.value,
    provider: provider.value,
    baseUrl: url.value,
    credential: reference.value,
    billing: billed.value,
    spendCap: cap.value,
    ...(chosen.value === undefined ? {} : { model: chosen.value }),
    ...(windowTokens.value === undefined
      ? {}
      : { contextWindow: windowTokens.value }),
    models: allowed.value,
  });
}

/** The default configuration directory of a provider account: its own, never the host's harness directory. */
function harnessDirectory(name: string): string {
  return join(homedir(), ".local", "state", "jig", "harness", name);
}

/** A `kind: provider` entry, `where` naming it in every reason. */
export function providerAccount(
  value: Record<string, unknown>,
  where: string,
  settings: CredentialSettings,
  maxPerAccount: number,
): Checked<MachineAccount> {
  const known = only(value, PROVIDER_KEYS, where);
  if (!known.ok) return known;
  const name = accountName(value.name, where);
  if (!name.ok) return name;
  if (settings.credentialCommand === null)
    return invalid(
      `${where} (${name.value}) is a provider account and the machine file names no credential_command to resolve its credential`,
    );
  const fields = providerFields(value, `${where} (${name.value})`, settings);
  if (!fields.ok) return fields;
  const configDir =
    value.config_dir === undefined || value.config_dir === null
      ? ok(harnessDirectory(name.value))
      : path(value.config_dir, `${where}.config_dir`);
  if (!configDir.ok) return configDir;
  const served = slotsAndStages(value, where, name.value, maxPerAccount);
  if (!served.ok) return served;
  const provider = fields.value;
  const extraRouteHosts = ownEntry(settings.providerHosts, provider.provider);
  const profile = settings.providerProfiles?.[provider.provider];
  return ok({
    name: name.value,
    vendor: HARNESS_VENDOR[provider.harness],
    configDir: configDir.value,
    identity: providerIdentity(
      provider.provider,
      provider.credential,
      provider.baseUrl,
    ),
    ...served.value,
    provider: {
      ...provider,
      ...(profile === undefined
        ? {}
        : { protocol: profile.protocol, allowedHosts: [...profile.hosts] }),
      ...(profile === undefined && extraRouteHosts.length > 0
        ? { extraRouteHosts }
        : {}),
    },
  });
}
