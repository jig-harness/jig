// Scope: from a verified ID token to a session or a refusal. The caller has
// checked the token; here its subject becomes the person's name, its groups
// become access, and a person who holds none gets the page that says so.
import { type GroupProblem, groupsOf } from "../core/viewer/group-access.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { ViewerProfile } from "../storage/viewers.ts";
import type { IdentityContext } from "./context.ts";
import { type RefusalPage, refusalPage } from "./refusal-page.ts";
import { oidcPrincipal } from "./viewer-names.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

const MAX_NAME = 128;
const MAX_EMAIL = 254;

/** A provider's text as one line without characters that hide or reorder it. */
function shown(value: unknown, most: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value
    .toWellFormed()
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
  return [...line].slice(0, most).join("") || undefined;
}

/** The email and display name of the token. An email that the provider says it
 * has not verified is left out. */
function profileOf(claims: Readonly<Record<string, unknown>>): ViewerProfile {
  const verified =
    claims.email_verified !== false && claims.email_verified !== "false";
  const email = verified ? shown(claims.email, MAX_EMAIL) : undefined;
  const displayName = shown(claims.name, MAX_NAME);
  return {
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

export type CompanySignIn =
  | { readonly ok: true; readonly token: string; readonly expiresAtMs: number }
  | { readonly ok: false; readonly page: RefusalPage };

export function companySignIn(
  { oidc }: Pick<IdentityContext, "oidc">,
  {
    openSession,
    groups: access,
  }: Pick<ViewerSessions, "openSession" | "groups">,
  onGroups: (problem: GroupProblem | undefined) => void,
) {
  /** Open a session for the person of this verified ID token, or say why not. */
  return async (
    claims: Readonly<Record<string, unknown>>,
  ): Promise<CompanySignIn> => {
    const principalId =
      oidc &&
      typeof claims.sub === "string" &&
      oidcPrincipal(oidc.issuer, claims.sub);
    if (!principalId) throw new RequestRefusal("unauthorized");
    const { groups, problem } = groupsOf(claims, oidc.groupClaim);
    onGroups(problem);
    const profile = profileOf(claims);
    try {
      const session = await openSession(principalId, { groups, profile });
      return { ok: true, ...session };
    } catch (error) {
      // Only this code says that the person holds nothing here. A Hub that
      // cannot answer now is no reason to tell them so.
      if (
        !(error instanceof RequestRefusal) ||
        error.failure.code !== "grant-changed"
      )
        throw error;
      // A revoked member of a mapped group is not kept out by their groups.
      const reason =
        oidc.groupGrants.length && !access?.partsOf(groups).length
          ? (problem ?? "unmapped")
          : undefined;
      return { ok: false, page: refusalPage(principalId, profile, reason) };
    }
  };
}
