/** Read the routing settings a harness takes from its own account directory. */
import { codexResponsesConfig } from "../../shared/agent-harness/codex.ts";
import { join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { readBoundedText } from "../../shared/driver-report.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { type Checked, invalid } from "./machine-values.ts";
import { type Harness, isRoutingVariable } from "./provider-environment.ts";

const SETTINGS_LIMIT = 1024 * 1024;

const CLAUDE_PROVIDER_SWITCHES = new Set([
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
]);

type EndpointRefusal = (value: unknown, setting: string) => string | null;

/** Keep parser errors and untrusted settings values out of admission reports. */
function settingsOf(configDir: string, file: string): Checked<string | null> {
  const read = attempt("route-settings-unreadable", file, () =>
    readBoundedText(join(configDir, file), SETTINGS_LIMIT),
  );
  if (!read.ok)
    return (read.failure.cause as NodeJS.ErrnoException).code === "ENOENT"
      ? ok(null)
      : invalid(`${file} cannot be read to verify the route`);
  return read.value === null
    ? invalid(`${file} is too large to verify the route`)
    : ok(read.value);
}

/** Codex loads a literal dotenv assignment before startup and expands its value. */
function codexDotenvRefusal(configDir: string, pinned: boolean): string | null {
  const read = settingsOf(configDir, ".env");
  if (!read.ok) return read.failure.reason;
  // Match dotenvy's optional export prefix and Unicode whitespace, including
  // a leading BOM. Refuse the assignment without expanding or exposing its value.
  const assignment =
    /^[\p{White_Space}\uFEFF]*(?:export\p{White_Space}+)?([A-Z_][A-Z_0-9]*)\p{White_Space}*=/iu;
  for (const line of read.value?.split("\n") ?? []) {
    const name = assignment.exec(line)?.[1]?.toUpperCase();
    if (name === undefined) continue;
    if (name === "OPENAI_BASE_URL")
      return ".env sets OPENAI_BASE_URL; configure the endpoint in config.toml so the route can be verified";
    if (pinned && (isRoutingVariable(name) || name.startsWith("CODEX_")))
      return ".env overrides a variable used by the compatible profile";
  }
  return null;
}

function claudeBaseUrlRefusal(
  value: unknown,
  check: EndpointRefusal,
  pinned: boolean,
): string | null {
  return pinned
    ? "settings.json env.ANTHROPIC_BASE_URL overrides the profile's redirect-guarded endpoint"
    : check(value, "settings.json env.ANTHROPIC_BASE_URL");
}

function claudeRouteRefusal(
  settings: Record<string, unknown>,
  check: EndpointRefusal,
  pinned: boolean,
): string | null {
  const env = settings.env;
  if (env === undefined) return null;
  if (!isMapping(env)) return "settings.json env must be an object";
  for (const [key, value] of Object.entries(env)) {
    // On Windows a settings entry can reach the same variable in either case.
    const name = key.toUpperCase();
    if (name === "ANTHROPIC_BASE_URL") {
      const refusal = claudeBaseUrlRefusal(value, check, pinned);
      if (refusal !== null) return refusal;
    }
    // Claude Code versions have disagreed about false-looking values here;
    // the only route we can verify across versions is one without a switch.
    if (pinned && name !== "ANTHROPIC_BASE_URL" && isRoutingVariable(name))
      return "settings.json env overrides a variable set by the compatible profile";
    if (CLAUDE_PROVIDER_SWITCHES.has(name))
      return `settings.json env.${name} can select a different provider`;
  }
  return null;
}

function endpointRefusal(
  source: Record<string, unknown>,
  keys: readonly string[],
  context: string,
  check: EndpointRefusal,
): string | null {
  for (const key of keys) {
    if (source[key] === undefined) continue;
    const refusal = check(source[key], `${context} ${key}`);
    if (refusal !== null) return refusal;
  }
  return null;
}

function codexProviderRefusal(
  provider: string,
  providers: unknown,
  check: EndpointRefusal,
): string | null {
  if (providers !== undefined && !isMapping(providers))
    return "config.toml model_providers must be a table";
  const selected =
    providers !== undefined && Object.hasOwn(providers, provider)
      ? providers[provider]
      : undefined;
  if (provider === "openai" && selected === undefined) return null;
  if (
    !isMapping(selected) ||
    (provider !== "openai" && selected.base_url === undefined)
  )
    return "config.toml model_provider must select a provider with a verifiable base_url";
  return endpointRefusal(
    selected,
    ["base_url", "model_catalog_url"],
    "config.toml model_providers selected",
    check,
  );
}

function codexRouteRefusal(
  settings: Record<string, unknown>,
  check: EndpointRefusal,
): string | null {
  // Current Codex uses a CLI-selected profile file and rejects the legacy account-level selector.
  if (settings.profile !== undefined)
    return "config.toml profile selects an unverified profile";
  const provider =
    settings.model_provider === undefined ? "openai" : settings.model_provider;
  if (typeof provider !== "string" || provider === "")
    return "config.toml model_provider must name a provider";
  return (
    endpointRefusal(
      settings,
      ["openai_base_url", "chatgpt_base_url"],
      "config.toml",
      check,
    ) ?? codexProviderRefusal(provider, settings.model_providers, check)
  );
}

/** Why the account directory's route cannot be verified, or null for a verified route. */
export function defaultRouteRefusal(
  harness: Harness,
  configDir: string,
  check: EndpointRefusal,
  pinnedEndpoint?: string,
): string | null {
  if (harness === "opencode") return null;
  const claude = harness === "claude-code";
  if (!claude) {
    const dotenvRefusal = codexDotenvRefusal(
      configDir,
      pinnedEndpoint !== undefined,
    );
    if (dotenvRefusal !== null) return dotenvRefusal;
  }
  const file = claude ? "settings.json" : "config.toml";
  const read = settingsOf(configDir, file);
  if (!read.ok) return read.failure.reason;
  const source = read.value;
  if (source === null) return null;
  if (!claude && pinnedEndpoint !== undefined)
    return source === codexResponsesConfig(pinnedEndpoint)
      ? null
      : "config.toml differs from the profile's managed Responses configuration";
  const parsed = attempt<unknown, "route-settings-invalid">(
    "route-settings-invalid",
    file,
    () => (claude ? JSON.parse(source) : Bun.TOML.parse(source)),
  );
  if (!parsed.ok || !isMapping(parsed.value))
    return `${file} cannot be parsed to verify the route`;
  return claude
    ? claudeRouteRefusal(parsed.value, check, pinnedEndpoint !== undefined)
    : codexRouteRefusal(parsed.value, check);
}

/** Whether Claude Code's `settings.json` sets `env.ANTHROPIC_BASE_URL` (which outranks process env), failing closed with cause when unreadable or malformed. */
export function claudeSettingsBaseUrl(
  configDir: string,
): Outcome<boolean, "route-settings-unreadable" | "route-settings-invalid"> {
  const read = attempt("route-settings-unreadable", "settings.json", () =>
    readBoundedText(join(configDir, "settings.json"), SETTINGS_LIMIT),
  );
  if (!read.ok)
    return (read.failure.cause as NodeJS.ErrnoException).code === "ENOENT"
      ? ok(false)
      : failed(
          "route-settings-unreadable",
          "settings.json cannot be read to verify the route",
          read.failure.cause,
        );
  if (read.value === null)
    return failed(
      "route-settings-unreadable",
      "settings.json is too large to verify the route",
    );
  const parsed = attempt<unknown, "route-settings-invalid">(
    "route-settings-invalid",
    "settings.json",
    () => JSON.parse(read.value as string),
  );
  if (!parsed.ok)
    return failed(
      "route-settings-invalid",
      "settings.json cannot be parsed to verify the route",
      parsed.failure.cause,
    );
  if (!isMapping(parsed.value))
    return failed(
      "route-settings-invalid",
      "settings.json cannot be parsed to verify the route",
    );
  const env = parsed.value.env;
  if (env === undefined) return ok(false);
  if (!isMapping(env))
    return failed(
      "route-settings-invalid",
      "settings.json env must be an object",
    );
  return ok(
    Object.keys(env).some((key) => key.toUpperCase() === "ANTHROPIC_BASE_URL"),
  );
}
