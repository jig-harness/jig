// Scope: the settings of the company's identity provider that decide who may
// do what: its issuer, and what each mapped group gives.
import type { ViewerCapability } from "@jig/protocol/contract";
import type { GroupGrant } from "../core/viewer/group-access.ts";
import { uniqueSorted } from "../core/viewer/sorted.ts";
import { exact, fail, list } from "./fields.ts";

// `work.merge` needs the person's GitHub login and `fleet.admin` a decision per
// person, so no group gives either.
const CAPABILITIES: readonly string[] = [
  "work.read",
  "work.operate",
  "health.read",
  "fleet.read",
] satisfies ViewerCapability[];
const REPOSITORY = /^(?=.{3,200}$)[a-z0-9._-]+\/[a-z0-9._-]+$/;
const CLAIM = /^[\x21-\x7e]{1,128}$/;
const MAX_GRANTS = 200;
const MAX_REPOSITORIES = 500;

export interface OidcSettings {
  readonly issuer: string;
  readonly groupClaim: string;
  readonly groupGrants: readonly GroupGrant[];
}

function issuer(value: unknown): string {
  const url =
    typeof value === "string" && value === value.trim()
      ? URL.parse(value)
      : null;
  if (
    typeof value !== "string" ||
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    /[?#]/.test(value)
  )
    return fail("Invalid oidc issuer: it must be an HTTPS address");
  return value;
}

function capability(value: unknown): ViewerCapability {
  if (value === "work.merge" || value === "fleet.admin")
    return fail(
      `Invalid oidc groupGrants: ${value} is given per person, with allow`,
    );
  return typeof value === "string" && CAPABILITIES.includes(value)
    ? (value as ViewerCapability)
    : fail("Invalid oidc groupGrants capabilities");
}

const repository = (value: unknown): string =>
  typeof value === "string" && REPOSITORY.test(value)
    ? value
    : fail("Invalid oidc groupGrants repositories");

const itself = <T>(value: T) => value;

function groupGrant(value: unknown): GroupGrant {
  exact(value, ["group", "repositories", "capabilities", "fleetScope"]);
  const { group, repositories, capabilities, fleetScope } = value;
  if (typeof group !== "string" || group === "" || group.length > 256)
    return fail("Invalid oidc groupGrants group");
  if (fleetScope !== "none" && fleetScope !== "all")
    return fail("Invalid oidc groupGrants fleetScope");
  return {
    group,
    repositories:
      repositories === "all"
        ? "all"
        : uniqueSorted(
            list(
              repositories,
              "oidc groupGrants repositories",
              MAX_REPOSITORIES,
              repository,
              itself,
            ),
          ),
    capabilities: uniqueSorted(
      list(
        capabilities,
        "oidc groupGrants capabilities",
        CAPABILITIES.length + 2,
        capability,
        itself,
      ),
    ),
    fleetScope,
  };
}

/** A company's people reach the first delivery through the front only, so the
 * Hub must serve both the front's viewers and signed-in ones. */
export function readOidc(
  value: unknown,
  authMode: unknown,
): OidcSettings | undefined {
  if (value === undefined) return undefined;
  if (authMode !== "both") return fail("oidc needs authMode both");
  exact(value, ["issuer", "groupClaim", "groupGrants"]);
  const { groupClaim, groupGrants } = value;
  if (typeof groupClaim !== "string" || !CLAIM.test(groupClaim))
    return fail("Invalid oidc groupClaim");
  return {
    issuer: issuer(value.issuer),
    groupClaim,
    groupGrants:
      Array.isArray(groupGrants) && !groupGrants.length
        ? []
        : list(
            groupGrants,
            "oidc groupGrants",
            MAX_GRANTS,
            groupGrant,
            ({ group }) => group,
          ),
  };
}
