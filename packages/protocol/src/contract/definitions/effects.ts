// Scope: the effects definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/effects.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { effectsPart1 } from "./effects-1.ts";
import { effectsPart2 } from "./effects-2.ts";

import { effectsMergeSend } from "./effects-merge-send.ts";

export const effects: ContractDocument = {
  file: "effects.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/effects.schema.json",
  title:
    "Hosted Hub Protocol Boundary 6: Unified Effect Admission, Settlement, Escalation and Admin Resolution",
  definitions: merge([effectsPart1, effectsPart2, effectsMergeSend]),
};
