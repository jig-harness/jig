import {
  type AllowedProviders,
  isAllowedProviders,
  isAccountBudgetProvider,
} from "@jig/protocol/contract";
import { load } from "../../../../plugin/shared/yaml.ts";
import { object } from "../server/wire.ts";

const KEY = "dispatch.allowed_providers";
export const UNREAD_PROVIDER_POLICY = `The Hub could not read ${KEY} from the managed base branch.`;

type ProviderPolicy =
  | { readonly ok: true; readonly providers: AllowedProviders | null }
  | { readonly ok: false; readonly reason: string };

export function providerPolicyOf(blob: unknown): ProviderPolicy {
  if (blob === null) return { ok: true, providers: null };
  const entry = object(blob);
  if (
    entry?.isTruncated !== false ||
    typeof entry.text !== "string" ||
    entry.text.length > 256_000
  )
    return { ok: false, reason: UNREAD_PROVIDER_POLICY };

  let parsed: unknown;
  try {
    parsed = load(entry.text);
  } catch {
    return {
      ok: false,
      reason: `The base branch's .config/jig.yaml is invalid. The Hub could not read ${KEY}.`,
    };
  }
  if (parsed === undefined || parsed === null)
    return { ok: true, providers: null };
  const config = object(parsed);
  const dispatch = object(config?.dispatch);
  if (!config || (config.dispatch != null && !dispatch))
    return { ok: false, reason: UNREAD_PROVIDER_POLICY };
  const providers = dispatch?.allowed_providers;
  if (providers === undefined || providers === null)
    return { ok: true, providers: null };
  if (Array.isArray(providers)) {
    const unknown = providers.find(
      (value: unknown) =>
        typeof value === "string" && !isAccountBudgetProvider(value),
    );
    if (typeof unknown === "string")
      return {
        ok: false,
        reason: `${KEY} names an unknown provider ${JSON.stringify(unknown.slice(0, 24))}.`,
      };
  }
  return isAllowedProviders(providers)
    ? { ok: true, providers }
    : { ok: false, reason: `${KEY} must list distinct provider names.` };
}
