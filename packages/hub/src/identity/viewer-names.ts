// Scope: how a viewer is named. A front reports whatever identity it verified,
// often an email address, and a principal ID allows fewer characters.

// Sign-in providers and services have namespaces of their own.
const RESERVED = /^(?:github|oidc|service|front):/;
const FRONT = "front:";
const NAME = /^(?:front|github|oidc|service):[A-Za-z0-9._:/-]+$/;
const MAX_LENGTH = 128;

/** The principal a front's identity stands for. Every character a principal ID
 * lacks becomes `:` and its bytes in hex, so no two identities share a name. */
export function frontPrincipal(identity: string): string | undefined {
  const name = identity.trim().toLowerCase();
  if (name === "" || !name.isWellFormed() || RESERVED.test(name))
    return undefined;
  const encoded = name.replace(/[^a-z0-9._/-]/gu, (character) =>
    Array.from(
      new TextEncoder().encode(character),
      (byte) => `:${byte.toString(16).padStart(2, "0")}`,
    ).join(""),
  );
  const principal = FRONT + encoded;
  return principal.length <= MAX_LENGTH ? principal : undefined;
}

/** The viewer an administrator names: `front:` with the identity as the front
 * reports it, or the exact name of a service or a signed-in person. */
export function namedViewer(name: string):
  | {
      readonly principalId: string;
      readonly principalKind: "human" | "service";
    }
  | undefined {
  const principalId = name.startsWith(FRONT)
    ? (frontPrincipal(name.slice(FRONT.length)) ?? "")
    : name;
  if (!NAME.test(principalId) || principalId.length > MAX_LENGTH)
    return undefined;
  return {
    principalId,
    principalKind: principalId.startsWith("service:") ? "service" : "human",
  };
}

/** The name an administrator uses for a stored principal. */
export function viewerName(principalId: string): string {
  if (!principalId.startsWith(FRONT)) return principalId;
  const identity = principalId
    .slice(FRONT.length)
    .replace(/(?::[0-9a-f]{2})+/g, (encoded) =>
      Buffer.from(encoded.replaceAll(":", ""), "hex").toString("utf8"),
    );
  return FRONT + identity;
}
