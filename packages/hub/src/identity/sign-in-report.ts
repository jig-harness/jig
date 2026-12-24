// Scope: what the running Hub knows about signing in with the company's
// provider that its settings cannot say: the names that another issuer made,
// who still comes in through the front, and whether the provider named groups.
import type { GroupLack } from "../core/viewer/group-access.ts";
import { hasTerms } from "../storage/viewers.ts";
import type { IdentityContext } from "./context.ts";
import { isFrontPrincipal, viewerName } from "./viewer-names.ts";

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
}

export function signInReport(
  { hub, now, oidc }: Pick<IdentityContext, "hub" | "now" | "oidc">,
  tally: Pick<ReturnType<typeof groupTally>, "now">,
) {
  return {
    signIn(): SignInReport {
      const byIssuer = Map.groupBy(hub.issuerNames(), ({ issuer }) => issuer);
      return {
        issuer: oidc?.issuer ?? null,
        names: [...byIssuer].map(([issuer, names]) => ({
          issuer,
          viewers: names.map(({ principalId }) => principalId),
        })),
        frontViewers: hub
          .viewers()
          .filter(
            (viewer) =>
              isFrontPrincipal(viewer.principalId) &&
              viewer.status === "active" &&
              hasTerms(viewer) &&
              viewer.expiresAtMs > now(),
          )
          .map(({ principalId }) => viewerName(principalId)),
        groups: tally.now(),
      };
    },
  };
}
