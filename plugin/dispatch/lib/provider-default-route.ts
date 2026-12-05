/** Read the routing settings a harness takes from its own account directory. */
import { join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { readBoundedText } from "../../shared/driver-report.ts";
import { attempt } from "../../shared/outcome.ts";
import type { Harness } from "./provider-environment.ts";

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
function settingsOf(configDir: string, file: string) {
  return attempt("route-settings-unreadable", file, () =>
    readBoundedText(join(configDir, file), SETTINGS_LIMIT),
  );
}

function claudeRouteRefusal(
  settings: Record<string, unknown>,
  check: EndpointRefusal,
): string | null {
  const env = settings.env;
  if (env === undefined) return null;
  if (!isMapping(env)) return "settings.json env must be an object";
  for (const [key, value] of Object.entries(env)) {
    // On Windows a settings entry can reach the same variable in either case.
    const name = key.toUpperCase();
    if (name === "ANTHROPIC_BASE_URL") {
      const refusal = check(value, "settings.json env.ANTHROPIC_BASE_URL");
      if (refusal !== null) return refusal;
    }
    if (
      CLAUDE_PROVIDER_SWITCHES.has(name) &&
      (typeof value !== "string" ||
        !["", "0", "false", "no", "off"].includes(value.toLowerCase()))
    )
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
): string | null {
  if (harness === "opencode") return null;
  const claude = harness === "claude-code";
  const file = claude ? "settings.json" : "config.toml";
  const read = settingsOf(configDir, file);
  if (!read.ok)
    return (read.failure.cause as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : `${file} cannot be read to verify the route`;
  if (read.value === null) return `${file} is too large to verify the route`;
  const source = read.value;
  const parsed = attempt<unknown, "route-settings-invalid">(
    "route-settings-invalid",
    file,
    () => (claude ? JSON.parse(source) : Bun.TOML.parse(source)),
  );
  if (!parsed.ok || !isMapping(parsed.value))
    return `${file} cannot be parsed to verify the route`;
  return claude
    ? claudeRouteRefusal(parsed.value, check)
    : codexRouteRefusal(parsed.value, check);
}
