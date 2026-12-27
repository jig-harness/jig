// Scope: what another installation bundles to verify a source binding the way
// the hub does (`OP-ID-11`): finding a registry, reading it on GitHub, and the
// verification itself, of one subject or several at once. It holds no hub
// server code.
export {
  isRefusal,
  type Refusal as BindingRefusal,
} from "../../core/source-bindings/refusals.ts";
export {
  type RegistryLocation,
  resolveRegistryLocation,
} from "../../core/source-bindings/registry-location.ts";
export {
  createSourceBindings,
  type SourceBindings,
} from "../../core/source-bindings/service.ts";
export type { GitHubApi } from "./github-calls.ts";
export { GitHubRefStore } from "./github-ref-store.ts";
export {
  type ConfiguredRegistry,
  parseRegistryConfiguration,
} from "./registry-configuration.ts";
