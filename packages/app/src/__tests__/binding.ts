// Scope: the browser binding from the contract declarations for app tests. A
// clean checkout's test run holds no generated modules.
import type { AudienceBinding } from "@jig/protocol/binding-runtime";
import type { BrowserCalls } from "@jig/protocol/bindings/browser";
import { BINDINGS } from "../../../protocol/src/contract/bindings.ts";
import { DOCUMENTS, registry } from "../../../protocol/src/contract/index.ts";
import {
  bindingPlan,
  type PlannedBinding,
} from "../../../protocol/scripts/contract/bindings.ts";
import { runtimeBinding } from "../../../protocol/scripts/contract/runtime-binding.ts";

const plan = bindingPlan(DOCUMENTS, registry, BINDINGS);
const browserPlan = plan.bindings.find(
  (binding) => binding.declaration.name === "browser",
) as PlannedBinding;

export const browser: AudienceBinding<BrowserCalls> =
  runtimeBinding<BrowserCalls>(browserPlan);
