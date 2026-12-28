// Scope: who may decide about an attempt from a page: a person in a browser
// who both reads and operates work. Their repository is checked apart.
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubRequest } from "../server/types.ts";

export function operatorAccess(request: HubRequest): ViewerAccess {
  const { kind } = request.principal;
  if (kind !== "session" && kind !== "front")
    throw new RequestRefusal("outside-scope");
  const { access } = sessionOf(request);
  if (
    access.audience !== "browser" ||
    access.principalKind !== "human" ||
    !access.capabilities.includes("work.operate") ||
    !access.capabilities.includes("work.read")
  )
    throw new RequestRefusal("outside-scope");
  return access;
}
