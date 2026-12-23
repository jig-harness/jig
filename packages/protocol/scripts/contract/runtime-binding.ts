// Scope: a binding assembled from the contract declarations at run time. A
// clean checkout's test run holds no generated modules, so tests read this
// instead of a generated audience binding, checking each message with the
// compiled validator of its definition.
import type {
  AudienceBinding,
  CallMap,
  MessageBinding,
} from "../../src/contract/binding-runtime.ts";
import type { PlannedBinding } from "./bindings.ts";

/** A planned binding with each message checked by its definition's compiled check. */
export function runtimeBinding<C extends CallMap = CallMap>(
  binding: PlannedBinding,
  checkOf: (schemaRef: string) => (value: unknown) => boolean,
): AudienceBinding<C> {
  const message = (m: { kind: string; schemaRef: string }): MessageBinding => ({
    kind: m.kind,
    check: checkOf(m.schemaRef),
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
