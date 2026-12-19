// Scope: a binding assembled from the contract declarations at run time. A
// clean checkout's test run holds no generated modules, so tests read this
// instead of a generated audience binding.
import type {
  AudienceBinding,
  CallMap,
  MessageBinding,
} from "../../src/contract/binding-runtime.ts";
import type { PlannedBinding } from "./bindings.ts";

/** A planned binding with checks that accept any message of its route's kind. */
export function runtimeBinding<C extends CallMap = CallMap>(
  binding: PlannedBinding,
): AudienceBinding<C> {
  const message = (m: { kind: string }): MessageBinding => ({
    kind: m.kind,
    check: () => true,
  });
  return {
    name: binding.declaration.name,
    routes: Object.fromEntries(
      binding.routes.map((route) => [
        route.name,
        {
          name: route.name,
          opIds: route.opIds,
          endpoints: route.endpoints,
          version: route.version,
          idempotencyClass: route.idempotencyClass,
          ...(route.capabilities === undefined
            ? {}
            : { capabilities: route.capabilities }),
          ...(route.bodiless ? { bodiless: true } : {}),
          ...(route.request === undefined
            ? {}
            : { request: message(route.request) }),
          replies: route.replies.map(message),
          deliveries: route.deliveries.map(message),
        },
      ]),
    ),
  };
}
