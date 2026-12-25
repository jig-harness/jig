// Scope: how a viewer is named. A front reports whatever identity it verified,
// often an email address, and a principal ID allows fewer characters. A person
// of the company's provider is named by a digest of its issuer and their
// subject there, which never change for one person.
import { createHash } from "node:crypto";

// Sign-in providers and services have namespaces of their own.
const RESERVED = /^(?:github|oidc|service|front):/;
const FRONT = "front:";
const OIDC = "oidc:";
const OIDC_SUBJECT = "oidc-subject:";
const OIDC_NAME = /^oidc:[0-9a-f]{64}$/;
// What an ID token may carry as its subject: at most 255 ASCII characters.
const SUBJECT = /^[\x20-\x7e]{1,255}$/;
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

/** Whether the principal came in with the front's own identity. */
export const isFrontPrincipal = (principalId: string) =>
  principalId.startsWith(FRONT);

/** Whether the principal is a person of the company's identity provider. */
export const isOidcPrincipal = (principalId: string) =>
  principalId.startsWith(OIDC);

/** The principal of the person whom the provider calls `subject`. */
export function oidcPrincipal(
  issuer: string,
  subject: string,
): string | undefined {
  if (!SUBJECT.test(subject)) return undefined;
  const digest = createHash("sha256").update(`${issuer}\0${subject}`);
  return OIDC + digest.digest("hex");
}

function namedPrincipal(name: string, issuer: string | undefined) {
  if (name.startsWith(FRONT)) return frontPrincipal(name.slice(FRONT.length));
  if (name.startsWith(OIDC_SUBJECT))
    return issuer === undefined
      ? undefined
      : oidcPrincipal(issuer, name.slice(OIDC_SUBJECT.length));
  // With a provider, every name of a person is a digest. Anything else is a
  // mistake that would allow or revoke nobody.
  if (issuer !== undefined && isOidcPrincipal(name) && !OIDC_NAME.test(name))
    return undefined;
  return name;
}

/** The viewer an administrator names: `front:` with the identity as the front
 * reports it, `oidc-subject:` with the person's subject at the provider, or the
 * exact name of a service or a signed-in person. */
export function namedViewer(
  name: string,
  issuer?: string,
):
  | {
      readonly principalId: string;
      readonly principalKind: "human" | "service";
    }
  | undefined {
  const principalId = namedPrincipal(name, issuer) ?? "";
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
