// Scope: the settings of the company's identity provider: how people sign in
// there, and what each group it names gives them here.
import { isAbsolute } from "node:path";
import type { ViewerCapability } from "@jig/protocol/contract";
import type { GroupGrant } from "../core/viewer/group-access.ts";
import { uniqueSorted } from "../core/viewer/sorted.ts";
import { exact, fail, list, path } from "./fields.ts";

// `work.merge` needs the person's GitHub login, and the others a decision per
// person, so no group gives one of them.
const PER_PERSON: readonly unknown[] = [
  "work.merge",
  "fleet.admin",
  "hub.export",
  "teams.configure",
] satisfies ViewerCapability[];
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
const CLIENT_ID = /^[\x21-\x7e]{1,256}$/;
const CLIENT_SECRET = /^[\x21-\x7e]{8,1024}$/;
// What a scope token may hold (RFC 6749, section 3.3).
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const MAX_SCOPES = 20;
const MAX_HOSTS = 10;

export interface OidcSettings {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecretFile: string;
  readonly scopes: readonly string[];
  /** Hosts beside the issuer's that the provider's endpoints may be on. */
  readonly endpointHosts: readonly string[];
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
  if (PER_PERSON.includes(value))
    return fail(
      `Invalid oidc groupGrants: ${String(value)} is given per person, with allow`,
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
  if (
    fleetScope !== "none" &&
    fleetScope !== "all" &&
    fleetScope !== "team-scoped"
  )
    return fail("Invalid oidc groupGrants fleetScope");
  const held = uniqueSorted(
    list(
      capabilities,
      "oidc groupGrants capabilities",
      CAPABILITIES.length + 2,
      capability,
      itself,
    ),
  );
  if (
    fleetScope === "team-scoped" &&
    !held.includes("health.read") &&
    !held.includes("fleet.read")
  )
    return fail(
      "Invalid oidc groupGrants fleetScope: team-scoped needs health.read or fleet.read beside it",
    );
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
    capabilities: held,
    fleetScope,
  };
}

function scope(value: unknown): string {
  if (value === "offline_access")
    return fail(
      "Invalid oidc scopes: the Hub keeps no token of the provider, so it asks for no offline_access",
    );
  return typeof value === "string" && SCOPE.test(value)
    ? value
    : fail("Invalid oidc scopes");
}

function scopes(value: unknown): readonly string[] {
  const read = list(value, "oidc scopes", MAX_SCOPES, scope, itself);
  return read.includes("openid")
    ? read
    : fail("Invalid oidc scopes: openid is needed");
}

const endpointHost = (value: unknown): string =>
  typeof value === "string" && HOST.test(value)
    ? value
    : fail("Invalid oidc endpointHosts: name hosts in lower case, no address");

/** Every field of `oidc`. Each of them is required. */
const FIELDS = [
  "issuer",
  "clientId",
  "clientSecretFile",
  "scopes",
  "endpointHosts",
  "groupClaim",
  "groupGrants",
];

/** Which fields of `oidc` are missing, and how many it should not have. The name
 * of an unknown field is not told: it may be a secret in the wrong place. */
export function wrongFields(value: unknown): readonly string[] {
  const names =
    typeof value === "object" && value !== null ? Object.keys(value) : [];
  const unknown = names.filter((name) => !FIELDS.includes(name)).length;
  return [
    ...FIELDS.filter((name) => !names.includes(name)).map(
      (name) => `${name} is missing`,
    ),
    ...(unknown ? [`${unknown} unknown field${unknown > 1 ? "s" : ""}`] : []),
  ];
}

const isEmpty = (value: unknown) => Array.isArray(value) && !value.length;

/** The client secret, as its file holds it. */
export function clientSecret(content: string): string {
  const secret = content.trim();
  return CLIENT_SECRET.test(secret)
    ? secret
    : fail("Invalid oidc client secret");
}

/** A company's people reach the first delivery through the front only, so the
 * Hub must serve both the front's viewers and signed-in ones. Browsers keep
 * and send the sign-in's cookies over HTTPS only. */
export function readOidc(
  value: unknown,
  hub: { readonly authMode?: unknown; readonly dashboardOrigin?: unknown },
): OidcSettings | undefined {
  if (value === undefined) return undefined;
  if (hub.authMode !== "both") return fail("oidc needs authMode both");
  const { dashboardOrigin } = hub;
  if (
    typeof dashboardOrigin !== "string" ||
    !dashboardOrigin.startsWith("https://")
  )
    return fail("oidc needs a dashboardOrigin with HTTPS");
  exact(value, FIELDS);
  const { clientId, clientSecretFile, endpointHosts, groupClaim, groupGrants } =
    value;
  if (typeof clientId !== "string" || !CLIENT_ID.test(clientId))
    return fail("Invalid oidc clientId");
  if (typeof clientSecretFile !== "string" || !isAbsolute(clientSecretFile))
    return fail(
      "Invalid oidc clientSecretFile: name the file by its full path",
    );
  if (typeof groupClaim !== "string" || !CLAIM.test(groupClaim))
    return fail("Invalid oidc groupClaim");
  return {
    issuer: issuer(value.issuer),
    clientId,
    clientSecretFile: path(clientSecretFile),
    scopes: scopes(value.scopes),
    endpointHosts: isEmpty(endpointHosts)
      ? []
      : list(
          endpointHosts,
          "oidc endpointHosts",
          MAX_HOSTS,
          endpointHost,
          itself,
        ),
    groupClaim,
    groupGrants: isEmpty(groupGrants)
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
