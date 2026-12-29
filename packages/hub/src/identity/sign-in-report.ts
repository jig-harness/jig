// Scope: what the running Hub knows about signing in with the company's
// provider that its settings cannot say: the names that another issuer made,
// who still comes in through the front, whether anybody can sign in at all, and
// whether the provider named groups.
import type { GroupLack } from "../core/viewer/group-access.ts";
import { hasTerms } from "../storage/viewers.ts";
import type { IdentityContext } from "./context.ts";
import {
  isFrontPrincipal,
  isOidcPrincipal,
  viewerName,
} from "./viewer-names.ts";

/** How often the groups of a sign-in since the Hub started gave nothing. */
export interface GroupTally extends Readonly<Record<GroupLack, number>> {
  readonly signIns: number;
}

export function groupTally() {
  const counts = {
    signIns: 0,
    missing: 0,
    malformed: 0,
    "too-many": 0,
    unmapped: 0,
  };
  return {
    count(lack: GroupLack | undefined): void {
      counts.signIns += 1;
      if (lack) counts[lack] += 1;
    },
    now: (): GroupTally => ({ ...counts }),
  };
}

export interface SignInReport {
  /** The issuer this Hub runs with, or null without company sign-in. */
  readonly issuer: string | null;
  /** The people allowed or revoked by name, under the issuer of that name. */
  readonly names: readonly {
    readonly issuer: string;
    readonly viewers: readonly string[];
  }[];
  readonly frontViewers: readonly string[];
  readonly groups: GroupTally;
  /** How many groups of the running mapping, and how many people allowed by
   * name, company sign-in lets in. A Hub of an earlier release does not say. */
  readonly letsIn?:
    | { readonly groups: number; readonly people: number }
    | undefined;
}

export function signInReport(
  { hub, now, oidc }: Pick<IdentityContext, "hub" | "now" | "oidc">,
  tally: Pick<ReturnType<typeof groupTally>, "now">,
) {
  return {
    signIn(): SignInReport {
      const nowMs = now();
      const active = hub
        .viewers()
        .filter(
          (viewer) =>
            viewer.status === "active" &&
            hasTerms(viewer) &&
            viewer.expiresAtMs > nowMs,
        );
      const byIssuer = Map.groupBy(hub.issuerNames(), ({ issuer }) => issuer);
      // A name that another issuer made is nobody's under this one.
      const elsewhere = new Set(
        [...byIssuer].flatMap(([issuer, names]) =>
          issuer === oidc?.issuer
            ? []
            : names.map(({ principalId }) => principalId),
        ),
      );
      return {
        issuer: oidc?.issuer ?? null,
        names: [...byIssuer].map(([issuer, names]) => ({
          issuer,
          viewers: names.map(({ principalId }) => principalId),
        })),
        frontViewers: active
          .filter(({ principalId }) => isFrontPrincipal(principalId))
          .map(({ principalId }) => viewerName(principalId)),
        groups: tally.now(),
        letsIn: {
          groups: oidc?.groupGrants.length ?? 0,
          people: active.filter(
            ({ principalId }) =>
              isOidcPrincipal(principalId) && !elsewhere.has(principalId),
          ).length,
        },
      };
    },
  };
}
