// Scope: `doctor`, the operator's check of sign-in with the company's provider:
// the settings, the secret's file, the provider's discovery document through
// the Hub's own governed door, and what only the running Hub knows. It changes
// nothing, and it names a setting that is wrong, never a secret or the value of
// a setting that it could not read.
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { readFileSync } from "node:fs";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { GroupTally, SignInReport } from "../identity/sign-in-report.ts";
import { createOidcProvider, type OidcFailure } from "../oidc/provider.ts";
import type { OidcTransportOptions } from "../oidc/transport.ts";
import { isOrigin } from "../server/startup.ts";
import { askHub } from "./administration-cli.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { ConfigurationError } from "./fields.ts";
import { type Finding, findingLine } from "./finding.ts";
import {
  clientSecret,
  type OidcSettings,
  readOidc,
  wrongFields,
} from "./oidc-config.ts";
import { readSecretFile } from "./secret-file.ts";

type SignInAnswer =
  | { readonly ok: true; readonly value: SignInReport }
  | { readonly ok: false; readonly code: string };

export interface DoctorOptions {
  /** How the provider is reached, for a test that has none. */
  readonly transport?: Pick<
    OidcTransportOptions,
    "clock" | "lookup" | "sendRaw"
  >;
  /** What the running Hub says. */
  readonly ask?: (file: string) => Promise<SignInAnswer>;
}

const ok = (check: Finding["check"], text: string): Finding => ({
  level: "ok",
  check,
  text,
});
const warn = (check: Finding["check"], text: string): Finding => ({
  level: "warn",
  check,
  text,
});
const fail = (check: Finding["check"], text: string): Finding => ({
  level: "fail",
  check,
  text,
});

type Settings = Readonly<Record<string, unknown>>;

/** The settings, or a text that says why there are none. */
function readSettings(file: string): Settings | string {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "The configuration cannot be read as JSON.";
  }
  return isRecord(settings) ? settings : "The configuration is no JSON object.";
}

function redirectOf({ dashboardOrigin }: Settings): Finding {
  return typeof dashboardOrigin === "string" &&
    dashboardOrigin.startsWith("https://") &&
    isOrigin(dashboardOrigin)
    ? ok(
        "redirect",
        `The provider must know this redirect address, exactly: ${dashboardOrigin}/auth/callback`,
      )
    : fail(
        "redirect",
        "dashboardOrigin must be an HTTPS address alone, in lower case and without a path or a last slash: the redirect address is made from it.",
      );
}

/** The provider's settings, or what is wrong with them. The check of the
 * dashboard's address has its own line. */
function settingsOf(settings: Settings): OidcSettings | Finding {
  const { authMode, oidc } = settings;
  try {
    return (
      readOidc(oidc, { authMode, dashboardOrigin: "https://any.invalid" }) ??
      warn("settings", "This Hub has no oidc settings: nobody signs in here.")
    );
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    const fields = wrongFields(oidc);
    return fail(
      "settings",
      fields.length ? `In oidc: ${fields.join(", ")}.` : `${error.message}.`,
    );
  }
}

function secretOf({ clientSecretFile }: OidcSettings): Finding {
  try {
    clientSecret(readSecretFile(clientSecretFile, 0o600));
    return ok("secret", "clientSecretFile is private and holds a secret.");
  } catch (error) {
    if (error instanceof Refusal)
      return fail(
        "secret",
        "clientSecretFile must be a file with mode 0600 that the Hub's account owns. Run doctor as that account.",
      );
    return fail(
      "secret",
      error instanceof ConfigurationError
        ? "clientSecretFile must hold the client secret alone: 8 to 1024 visible characters."
        : "clientSecretFile cannot be read.",
    );
  }
}

const PROVIDER: Readonly<Partial<Record<OidcFailure, string>>> = {
  "provider-unavailable": "The provider gives no answer.",
  "address-refused":
    "The issuer's host has no public address, and the Hub asks no other.",
  "redirect-refused":
    "The provider answers with a redirect, which the Hub does not follow. The issuer is probably not exact.",
  "request-refused":
    "The provider has no discovery document at the issuer. The issuer is probably not exact.",
  "answer-invalid":
    "The provider's discovery document cannot be read, or it lacks an endpoint.",
  "discovery-issuer-mismatch":
    "The provider calls itself by another issuer. Copy its own spelling, down to the last slash.",
  "discovery-endpoint-refused":
    "The provider has an endpoint on a host that endpointHosts does not name, or one without HTTPS.",
  "pkce-unsupported":
    "The provider does not say that it takes S256 code challenges, so nobody can sign in.",
};

async function providerOf(
  { issuer, clientId, endpointHosts }: OidcSettings,
  transport: DoctorOptions["transport"],
): Promise<Finding> {
  const provider = createOidcProvider({
    clock: createSystemClock(),
    ...transport,
    issuer,
    clientId,
    // Reading the discovery document needs no secret, so none is at hand.
    clientSecret: "",
    endpointHosts,
    recoveryEpoch: 1,
    instanceId: "doctor",
  });
  const found = await provider.endpoints();
  if (found.ok)
    return ok("provider", `The provider answers as the issuer ${issuer}.`);
  const { code } = found.failure;
  return fail("provider", PROVIDER[code] ?? `The provider's answer: ${code}.`);
}

export type HubAnswer =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string };

function asked(file: string, command: string): Promise<HubAnswer> {
  const config = checked("invalid-configuration", () =>
    readConfig(file, "provision"),
  );
  return askHub(config, { command });
}

const listedSources = (file: string) => asked(file, "bind-source-list");

async function runningHub(file: string): Promise<SignInAnswer> {
  const answer = await asked(file, "sign-in");
  return answer.ok
    ? { ok: true, value: answer.value as SignInReport }
    : { ok: false, code: answer.code };
}

const people = (count: number) =>
  count === 1 ? "1 person" : `${count} people`;

function issuerOf({ issuer }: OidcSettings, report: SignInReport): Finding {
  if (report.issuer === null)
    return warn(
      "issuer",
      "The running Hub started without company sign-in. Restart it to turn it on.",
    );
  const others = report.names.filter((one) => one.issuer !== issuer);
  const names = others.flatMap(({ viewers }) => viewers);
  const moved =
    report.issuer === issuer
      ? ""
      : ` The running Hub still has the issuer ${report.issuer}: a restart ends every session that signing in opened.`;
  if (names.length)
    return warn(
      "issuer",
      `${people(names.length)} allowed or revoked by name under another issuer (${others.map((one) => one.issuer).join(", ")}). Their names are new here, so neither the grant nor the revocation holds: allow or revoke each again by oidc-subject. The old names: ${names.join(", ")}.${moved}`,
    );
  return moved
    ? warn("issuer", moved.trim())
    : ok("issuer", "Every stored name was made under this issuer.");
}

/** The Hub does not know which person is the owner, so the operator judges it. */
function frontOf({ frontViewers }: SignInReport): Finding {
  const [only] = frontViewers;
  return frontViewers.length > 1
    ? warn(
        "front",
        `${people(frontViewers.length)} may come in through the front without signing in: ${frontViewers.join(", ")}. Only the owner should. Revoke the others, who keep what they have under their company name.`,
      )
    : ok(
        "front",
        only
          ? `Only ${only} may come in through the front without signing in. If that is not the owner, revoke it.`
          : "Nobody may come in through the front without signing in.",
      );
}

/** Whether company sign-in can let anybody in, without a name of theirs. A Hub that
 * started without it is told to restart by its issuer already. */
function peopleOf(
  { groupGrants }: OidcSettings,
  { issuer, letsIn }: SignInReport,
): Finding[] {
  if (issuer === null) return [];
  if (!letsIn)
    return [
      warn(
        "people",
        "The running Hub is of an earlier release and does not say whether company sign-in lets anybody in. Restart it with this release.",
      ),
    ];
  const { groups, people: named } = letsIn;
  if (groups || named)
    return [
      ok(
        "people",
        `Company sign-in can let people in. Groups in groupGrants: ${groups}. People allowed by name: ${named}. Whether a group has members, and is sent, shows only when one of them signs in.`,
      ),
    ];
  const [why, repair] = groupGrants.length
    ? [
        "the running Hub started without the groups that groupGrants has now",
        "Restart the Hub",
      ]
    : [
        "groupGrants is empty",
        "Add a group to groupGrants and restart the Hub, or allow a person by oidc-subject",
      ];
  return [
    warn(
      "people",
      `Company sign-in is on and lets nobody in: ${why}, and nobody is allowed by name. ${repair}.`,
    ),
  ];
}

const LACKS = {
  missing: "named no groups",
  malformed: "named groups in a form that the Hub does not read",
  "too-many": "came with more groups than the provider sends",
  unmapped: "had no group that groupGrants names",
} as const satisfies Partial<Record<keyof GroupTally, string>>;

const FILTER =
  "Set the provider's groups claim filter for this application, so that it sends the groups meant for the Hub under the name in groupClaim";

/** Somebody without a mapped group is no fault, but everybody may be one. */
function mappedOf(signIns: number, unmapped: number): Finding {
  if (unmapped === signIns)
    return warn(
      "groups",
      `None of the ${signIns} sign-ins since the Hub started had a group that groupGrants names. Compare the groupGrants that the Hub started with to what the provider sends. ${FILTER}.`,
    );
  const without = unmapped ? ` ${unmapped} ${LACKS.unmapped}.` : "";
  return ok(
    "groups",
    `Every sign-in since the Hub started named its groups (${signIns}).${without}`,
  );
}

/** Whether the provider sends groups shows only in what it sent. */
function groupsOf(settings: OidcSettings, groups?: GroupTally): Finding {
  if (!settings.groupGrants.length)
    return ok("groups", "groupGrants is empty: no group gives anything.");
  const scope = settings.scopes.includes("groups")
    ? ""
    : ' Some providers also want "groups" in scopes.';
  if (!groups?.signIns)
    return warn(
      "groups",
      `Not known until somebody has signed in since the Hub started. ${FILTER}.${scope}`,
    );
  const { signIns, unmapped } = groups;
  const unread = groups.missing + groups.malformed + groups["too-many"];
  if (!unread) return mappedOf(signIns, unmapped);
  const lacks = (["missing", "malformed", "too-many", "unmapped"] as const)
    .filter((lack) => groups[lack])
    .map((lack) => `${groups[lack]} ${LACKS[lack]}`);
  const text = `Of ${signIns} sign-ins since the Hub started, ${lacks.join(", ")}. These get nothing from a group. ${FILTER}.${scope}`;
  return unread === signIns ? fail("groups", text) : warn("groups", text);
}

/** A team gives nothing that `groupGrants` does not open, and a damaged one
 * gives nothing at all. A running Hub of an earlier release names neither. */
function teamsOf({
  teams = [],
  damagedTeams = [],
}: Partial<SignInReport>): Finding[] {
  const lacks = teams.flatMap(({ team, withoutGrant, gone }) => [
    ...(withoutGrant.length
      ? [
          `${team} shows no machine to ${withoutGrant.join(", ")}: groupGrants gives the group no "fleetScope": "team-scoped".`,
        ]
      : []),
    ...(gone.length
      ? [
          `${team} names machines that are no longer enrolled as shared ones: ${gone.join(", ")}.`,
        ]
      : []),
  ]);
  return [
    ...(damagedTeams.length
      ? [
          fail(
            "teams",
            `The stored record of ${damagedTeams.join(", ")} is damaged, so the team shows no machine to anybody. Set the team again, or remove it.`,
          ),
        ]
      : []),
    ...(lacks.length ? [warn("teams", lacks.join(" "))] : []),
  ];
}

/** Only a Hub of an earlier release does not know the question. */
const refusedOf = (code: string): Finding =>
  code === "invalid-request"
    ? warn(
        "hub",
        "The running Hub does not know this question, so it is of an earlier release. Its stored names and its front grants are not checked.",
      )
    : fail(
        "hub",
        `The running Hub refuses to say (${code}). Its log has more.`,
      );

async function hubFindings(
  file: string,
  settings: OidcSettings,
  ask: NonNullable<DoctorOptions["ask"]>,
): Promise<Finding[]> {
  let answer: SignInAnswer;
  try {
    answer = await ask(file);
  } catch (error) {
    const code = diagnostic(error);
    return [
      code === "hub-unreachable"
        ? warn(
            "hub",
            "The Hub does not answer, so its stored names and its front grants are not checked.",
          )
        : fail(
            "hub",
            `Another part of the configuration is wrong, so the Hub cannot start with it (${code}).`,
          ),
      groupsOf(settings),
    ];
  }
  if (!answer.ok) return [refusedOf(answer.code), groupsOf(settings)];
  const { value: report } = answer;
  return [
    issuerOf(settings, report),
    frontOf(report),
    ...peopleOf(settings, report),
    groupsOf(settings, report.groups),
    ...teamsOf(report),
  ];
}

const isFinding = (value: OidcSettings | Finding): value is Finding =>
  "level" in value && "check" in value;

export async function signInFindings(
  file: string,
  { transport, ask = runningHub }: DoctorOptions = {},
): Promise<readonly Finding[]> {
  const settings = readSettings(file);
  if (typeof settings === "string") return [fail("settings", settings)];
  const oidc = settingsOf(settings);
  if (isFinding(oidc))
    return oidc.level === "fail" ? [oidc, redirectOf(settings)] : [oidc];
  return [
    ok("settings", "The oidc settings can be read."),
    redirectOf(settings),
    secretOf(oidc),
    await providerOf(oidc, transport),
    ...(await hubFindings(file, oidc, ask)),
  ];
}

/** What stopped a project of the Jira site, if this Hub reads one. */
export async function jiraFindings(
  file: string,
  list: (file: string) => Promise<HubAnswer> = listedSources,
): Promise<readonly Finding[]> {
  const settings = readSettings(file);
  if (typeof settings === "string") return [];
  const { sources } = settings;
  if (!isRecord(sources) || sources.jira === undefined) return [];
  const unknown = (code: string) =>
    warn(
      "jira",
      `The Hub does not say whether a Jira project is stopped (${code}).`,
    );
  try {
    const answer = await list(file);
    if (!answer.ok) return [unknown(answer.code)];
    return Object.values(Object(answer.value)).flatMap((row) =>
      isRecord(row) &&
      Array.isArray(row.evidence) &&
      typeof row.hint === "string"
        ? [fail("jira", row.hint)]
        : [],
    );
  } catch (error) {
    return [unknown(diagnostic(error))];
  }
}

/** Print a line for each check. The exit code is 1 when one of them failed. */
export async function runDoctor(args: readonly string[]): Promise<void> {
  const [file, ...rest] = args;
  if (!file || rest.length) {
    console.error("usage: main.js doctor <configuration>");
    process.exitCode = 1;
    return;
  }
  const findings = [
    ...(await signInFindings(file)),
    ...(await jiraFindings(file)),
  ];
  for (const finding of findings) console.log(findingLine(finding));
  if (findings.some(({ level }) => level === "fail")) process.exitCode = 1;
}
