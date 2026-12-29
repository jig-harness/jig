// Scope: which capabilities a token may hold at all, whatever its owner may do.
import type { ViewerCapability } from "@jig/protocol/contract";
import type { LiveViewerGrant } from "./ports.ts";

type Kind = LiveViewerGrant["principalKind"];

/** A person merges and administers in their own session, never by a token. */
const NEVER: readonly ViewerCapability[] = ["work.merge", "fleet.admin"];
/** A service has nothing but tokens, and they only read. */
const SERVICE: readonly ViewerCapability[] = [
  "work.read",
  "health.read",
  "fleet.read",
];

export const serviceMayHold = (capability: ViewerCapability): boolean =>
  SERVICE.includes(capability);

export const tokenMayHold = (
  kind: Kind,
  capability: ViewerCapability,
): boolean =>
  !NEVER.includes(capability) &&
  (kind === "human" || serviceMayHold(capability));

/** What a token gets when nobody says what it is for. */
export const unnamedCapabilities = ({
  capabilities,
  principalKind,
}: Pick<
  LiveViewerGrant,
  "capabilities" | "principalKind"
>): ViewerCapability[] =>
  capabilities.filter((one) => tokenMayHold(principalKind, one));
