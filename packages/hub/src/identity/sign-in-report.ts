// Scope: what the running Hub knows about signing in with the company's
// provider that its settings cannot say: the names that another issuer made,
// who still comes in through the front, whether anybody can sign in at all,
// whether the provider named groups, and which teams show their members less
// than they say or are damaged.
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
  /** The teams that show somebody less than their terms say. */
  readonly teams: readonly {
    readonly team: string;
    /** Groups that the running mapping gives no machines of a team. */
    readonly withoutGrant: readonly string[];
    /** Machines that are no longer enrolled, or no longer shared. */
    readonly gone: readonly string[];
  }[];
  /** The teams whose stored row does not read, so that they show nothing. */
  readonly damagedTeams: readonly string[];
}

function lackingTeams({ hub, oidc }: Pick<IdentityContext, "hub" | "oidc">) {
  const shared = new Set(
    hub
      .enrollments()
      .filter((one) => one.status === "active" && one.hostKind === "shared")
      .map(({ hostId }) => hostId),
  );
  const seeing = new Set(
    oidc?.groupGrants
      .filter(({ fleetScope }) => fleetScope !== "none")
      .map(({ group }) => group),
  );
  return hub
    .teams()
    .map(({ teamId, groups, hostIds }) => ({
      team: teamId,
      withoutGrant: groups.filter((group) => !seeing.has(group)),
      gone: hostIds.filter((hostId) => !shared.has(hostId)),
    }))
    .filter(({ withoutGrant, gone }) => withoutGrant.length + gone.length > 0);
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
        teams: lackingTeams({ hub, oidc }),
        damagedTeams: hub.damagedTeams(),
      };
    },
  };
}
