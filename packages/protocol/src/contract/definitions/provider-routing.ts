import { Type } from "typebox";

export const providerRouting = {
  allowedProviders: Type.Array(
    Type.Ref("common.schema.json#/$defs/accountBudgetProvider"),
    { maxItems: 7, uniqueItems: true },
  ),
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
