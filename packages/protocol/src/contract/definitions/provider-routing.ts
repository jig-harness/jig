// Scope: the provider names of a repository's dispatch policy, and the
// providers a host's runners reach. The policy names OpenCode Go apart from
// OpenCode's other routes; account budget reports do not.
import { Type } from "typebox";

const DISPATCH_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "gemini",
  "openscale",
  "melious",
  "openrouter",
  "opencode",
  "opencode-go",
  "other",
] as const;

export const providerRouting = {
  dispatchProvider: Type.Enum([...DISPATCH_PROVIDERS], { type: "string" }),
  allowedProviders: Type.Array(Type.Ref("#/$defs/dispatchProvider"), {
    maxItems: DISPATCH_PROVIDERS.length,
    uniqueItems: true,
  }),
  runnerProviderRoutes: Type.Array(
    Type.Object(
      {
        repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
        pickup: Type.Ref("#/$defs/allowedProviders"),
        repair: Type.Ref("#/$defs/allowedProviders"),
        followup: Type.Ref("#/$defs/allowedProviders"),
        review: Type.Ref("#/$defs/allowedProviders"),
      },
      { additionalProperties: false },
    ),
    { maxItems: 500 },
  ),
};
