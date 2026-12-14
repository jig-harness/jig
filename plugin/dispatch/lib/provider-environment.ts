/**
 * Where a launch's harness sends its model requests, and how it
 * authenticates: the **routing namespace** of its environment.
 *
 * The invariant: every variable in the routing namespace that a launch
 * carries was put there by the routing table below, never copied from the
 * host. The namespace is every name under a vendor's prefix
 * (`ROUTING_PREFIXES`: `ANTHROPIC_…`, `OPENAI_…`, `AZURE_OPENAI_…`, Claude
 * Code's cloud switches `CLAUDE_CODE_USE_…` and `CLAUDE_CODE_SKIP_…`), the
 * credential and switch names outside those prefixes (`ROUTING_NAMES`) and
 * Jig's own launch variables; `CODEX_…` is removed with Codex's session
 * markers (`accounts.ts`, `runtime/process-environment.ts`). Each removal
 * matches a name whatever its letter case: environment names are
 * case-insensitive on Windows, so `Anthropic_Base_Url` would otherwise
 * survive the copy.
 *
 * A subscription account's launch carries nothing of the namespace: its
 * harness reaches the vendor's own endpoint with the login in its
 * configuration directory, so a host's `ANTHROPIC_BASE_URL`, auth token or
 * custom headers cannot send a repository's code to a provider its allow
 * list does not name. A provider account's launch also removes every other
 * provider's key (`OTHER_PROVIDER_KEYS`), then adds what the routing table
 * (`ROUTES`) gives its harness and provider: its credential under the
 * variable that pair authenticates with, the variables that pair needs
 * empty, its base URL where it names one, and its identity
 * (`PROVIDER_IDENTITY_VARIABLE`), which the drive's identity resolver reads.
 * A pair the table lacks is never admitted (`provider-account.ts`).
 *
 * The invariant covers the environment a launch starts with, not what the
 * harness reads after it starts. A checkout's own settings (Claude Code's
 * `.claude/settings.json` `env`, a trusted project's `.codex/config.toml`)
 * can still set a routing variable inside a pass: that is the checkout's
 * trust, as its hooks are, and the repository's own reviewed files decide it.
 */
import { SECRET_VARIABLES } from "../../shared/credentials.ts";
import { Defect } from "../../shared/outcome.ts";
import { claudeCode } from "../../shared/agent-harness/claude-code.ts";
import {
  CODEX_NAME,
  CODEX_PROFILE_BASE_URL_ENV,
  codex,
} from "../../shared/agent-harness/codex.ts";
import { harnessOfProgram } from "../../shared/agent-harness/index.ts";
import { opencode } from "../../shared/agent-harness/opencode.ts";
import {
  PROVIDER_IDENTITY_VARIABLE,
  PROVIDER_MODEL_VARIABLE,
} from "../../skills/drive-pr/scripts/lib/identity.ts";

/**
 * The variable the wrapper hands a resolved credential to its supervisor
 * in (`provider-launch.ts`); never part of a pass's environment.
 */
export const CREDENTIAL_HANDOFF = "JIG_PROVIDER_CREDENTIAL";

/**
 * The variable the wrapper hands its supervisor the names no pass may
 * carry in (`credential_env`, comma-separated names and never a value);
 * never part of a pass's environment.
 */
export const WITHHELD_HANDOFF = "JIG_WITHHELD_VARIABLES";

/** The vendors' prefixes: every name under one is the routing table's alone. */
export const ROUTING_PREFIXES = [
  "ANTHROPIC_",
  "OPENAI_",
  "AZURE_OPENAI_",
  "CLAUDE_CODE_USE_",
  "CLAUDE_CODE_SKIP_",
] as const;

/** The routing names outside the prefixes: a vendor's login token and cloud key, and Jig's own launch variables. */
const ROUTING_NAMES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  CREDENTIAL_HANDOFF,
  WITHHELD_HANDOFF,
  CODEX_PROFILE_BASE_URL_ENV,
  PROVIDER_IDENTITY_VARIABLE,
  PROVIDER_MODEL_VARIABLE,
  SECRET_VARIABLES,
] as const;

/** Every other model provider's key and switch a provider account's launch removes besides. */
const OTHER_PROVIDER_KEYS = [
  "CODEX_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "MINIMAX_API_KEY",
  "OPENCODE_API_KEY",
  "MELIOUS_API_KEY",
] as const;

/** Every name a provider account's launch removes before the routing table adds its own (with `ROUTING_PREFIXES`). */
export const PROVIDER_KEYS = [
  ...ROUTING_NAMES,
  ...OTHER_PROVIDER_KEYS,
] as const;

/** Whether `name` is in the routing namespace, whatever its letter case. */
export function isRoutingVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    ROUTING_NAMES.some((n) => n === upper) ||
    ROUTING_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/** `env` without the variables `names` lists and those that start with one of `prefixes`, whatever their letter case. */
export function withoutVariables(
  env: Record<string, string>,
  names: readonly string[],
  prefixes: readonly string[] = [],
): Record<string, string> {
  const listed = new Set(names.map((name) => name.toUpperCase()));
  const starts = prefixes.map((prefix) => prefix.toUpperCase());
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (listed.has(upper) || starts.some((prefix) => upper.startsWith(prefix)))
      delete env[name];
  }
  return env;
}

/** `env` with nothing of the routing namespace: what every launch starts from. */
export function withoutRouting(
  env: Record<string, string>,
): Record<string, string> {
  return withoutVariables(env, ROUTING_NAMES, ROUTING_PREFIXES);
}

/** The harnesses a provider account may run in: each vendor's own program, and OpenCode, which reaches many providers. */
export const HARNESS_VENDOR = {
  "claude-code": claudeCode.program,
  codex: codex.program,
  opencode: opencode.program,
} satisfies Record<string, string>;
export type Harness = keyof typeof HARNESS_VENDOR;

/** How one harness reaches one provider: the variables the routing table sets. */
interface ProviderRoute {
  /** The variable the resolved credential goes in. */
  credential: string;
  /** The variable the base URL goes in; `null` where the harness's provider pin carries it (`providerPin`). */
  baseUrl: string | null;
  /** Variables set to the empty string, so the harness does not prefer another way to authenticate. */
  emptied: readonly string[];
}

/**
 * The routing table: for each harness, the providers it authenticates to
 * and how. Claude Code reaches Anthropic with an API key; OpenRouter's
 * Anthropic-compatible endpoint takes its key as a bearer token
 * (`ANTHROPIC_AUTH_TOKEN`), with `ANTHROPIC_API_KEY` empty so Claude Code
 * sends no other key. Codex reaches OpenAI with an API key. OpenCode reaches
 * Melious, OpenCode Go and OpenRouter, each with the key its own catalog
 * reads, and its base URL in the provider pin that enables that provider
 * alone (`providerPin`, set beside the route). Any other pair has no route
 * and is not admitted.
 */
const ROUTES = {
  "claude-code": {
    anthropic: {
      credential: "ANTHROPIC_API_KEY",
      baseUrl: "ANTHROPIC_BASE_URL",
      emptied: [],
    },
    openrouter: {
      credential: "ANTHROPIC_AUTH_TOKEN",
      baseUrl: "ANTHROPIC_BASE_URL",
      emptied: ["ANTHROPIC_API_KEY"],
    },
  },
  codex: {
    openai: {
      credential: "OPENAI_API_KEY",
      baseUrl: "OPENAI_BASE_URL",
      emptied: [],
    },
  },
  opencode: {
    melious: { credential: "MELIOUS_API_KEY", baseUrl: null, emptied: [] },
    "opencode-go": {
      credential: "OPENCODE_API_KEY",
      baseUrl: null,
      emptied: [],
    },
    openrouter: {
      credential: "OPENROUTER_API_KEY",
      baseUrl: null,
      emptied: [],
    },
  },
} satisfies Record<Harness, Readonly<Record<string, ProviderRoute>>>;

const COMPATIBLE_ROUTES = {
  "anthropic-messages": {
    harness: "claude-code",
    route: ROUTES["claude-code"].openrouter,
  },
  "openai-responses": {
    harness: CODEX_NAME,
    route: { ...ROUTES.codex.openai, baseUrl: null },
  },
} as const;

export type ProviderProtocol = keyof typeof COMPATIBLE_ROUTES;

export function compatibleRoute(protocol: unknown) {
  return typeof protocol === "string" &&
    Object.hasOwn(COMPATIBLE_ROUTES, protocol)
    ? COMPATIBLE_ROUTES[protocol as ProviderProtocol]
    : null;
}

/** How `harness` reaches `provider`; `null` when the routing table has no route for the pair. */
function providerRoute(
  harness: Harness,
  provider: string,
  protocol?: ProviderProtocol,
): ProviderRoute | null {
  if (protocol !== undefined) {
    const compatible = compatibleRoute(protocol);
    return compatible?.harness === harness ? compatible.route : null;
  }
  const routes: Readonly<Record<string, ProviderRoute>> = ROUTES[harness];
  return Object.hasOwn(routes, provider) ? (routes[provider] ?? null) : null;
}

/** Why `provider` on `harness` is not admitted: the routing table has no route for it; `null` when it has one. */
export function unroutedProvider(
  harness: Harness,
  provider: string,
  protocol?: ProviderProtocol,
): string | null {
  if (providerRoute(harness, provider, protocol) !== null) return null;
  const known = Object.keys(ROUTES[harness]).join(", ");
  return `${harness} has no authentication mapping for ${provider} (it reaches ${known})`;
}

/** The hosts each built-in provider's own API answers on; a base URL elsewhere needs `provider_hosts`. */
export const PROVIDER_PROFILE_HOSTS: Readonly<
  Record<string, readonly string[]>
> = {
  anthropic: ["api.anthropic.com"],
  openai: ["api.openai.com"],
  openrouter: ["openrouter.ai"],
  gemini: ["generativelanguage.googleapis.com"],
  melious: ["api.melious.ai"],
  "opencode-go": ["opencode.ai"],
};

/** A loopback host: the only one a plain `http:` base URL may name. */
export function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/** What a provider account's launch adds to its environment, beside its configuration directory, and what its launch record carries. */
export interface ProviderLaunch {
  harness: Harness;
  protocol?: ProviderProtocol;
  /** The provider it bills, as a repository's allow list spells it. */
  provider: string;
  /** Where the harness sends its requests; `null` for the program's own default. */
  baseUrl: string | null;
  /** Hosts redirects may reach for this launch, lower-cased. */
  allowedHosts?: readonly string[];
  /** The derived identity (`provider:<provider>:<fingerprint>`). */
  identity: string;
  /** The account's default model at admission, when configured. */
  model?: string;
  /** The model's context window in tokens, when configured (`accounts[].context_window`). */
  contextWindow?: number;
}

/** What a provider account's launch record carries. */
export type ProviderRecord = ProviderLaunch;

/**
 * Remove the routing namespace and every other provider's key from `env`
 * and add the account's own route: its identity, its base URL where it
 * names one, the variables its route empties, and its resolved credential
 * where one is given (`null` for a read that needs no secret, such as the
 * identity check), and the harness's provider pin where it has one. A
 * pair with no route gets its identity and nothing else, so a launch on it
 * cannot authenticate; admission never reaches one.
 */
export function withProviderVariables(
  env: Record<string, string>,
  launch: ProviderLaunch,
  credential: string | null,
  headless = false,
  endpointOverride?: string,
): Record<string, string> {
  withoutVariables(env, PROVIDER_KEYS, ROUTING_PREFIXES);
  env[PROVIDER_IDENTITY_VARIABLE] = launch.identity;
  if (launch.model !== undefined) env[PROVIDER_MODEL_VARIABLE] = launch.model;
  const route = providerRoute(launch.harness, launch.provider, launch.protocol);
  if (route === null) return env;
  for (const name of route.emptied) env[name] = "";
  const effectiveBaseUrl = endpointOverride ?? launch.baseUrl;
  if (effectiveBaseUrl !== null && route.baseUrl !== null)
    env[route.baseUrl] = effectiveBaseUrl;
  const harness = harnessOfProgram(HARNESS_VENDOR[launch.harness]);
  // The pin is what holds a many-provider harness to one: a launch never goes without it.
  if (harness === null)
    throw new Defect(`no agent harness runs the program of ${launch.harness}`);
  Object.assign(
    env,
    harness.environment.providerPin(
      launch.provider,
      effectiveBaseUrl,
      headless,
    ) ?? {},
  );
  if (
    launch.contextWindow !== undefined &&
    harness.environment.contextWindowVariables !== undefined
  )
    Object.assign(
      env,
      harness.environment.contextWindowVariables(
        launch.contextWindow,
        launch.model,
      ),
    );
  if (credential !== null) {
    env[route.credential] = credential;
    env[SECRET_VARIABLES] = route.credential;
  }
  return env;
}
