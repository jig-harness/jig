// Scope: access to the dashboard for the person who installs. The Hub holds
// the truth: this step reads its list of viewers, and gives access only to a
// confirmed login that is not on it. Giving replaces everything a viewer has,
// so whatever stands there stays, also when it is less, more, ended or revoked.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { mustRun, type Ran, writeWhole } from "./commands.ts";
import { hubCommand, hubOptions, type HubSourceRunner } from "./source.ts";
import { HubInstallError } from "./staging.ts";

const DAYS = 90;
/** From here on a run says that the end is near. */
const LAST_DAYS = 14;
const DAY_MS = 86_400_000;

export interface AccessOptions extends HubSourceRunner {
  /** The Tailscale name of this machine. */
  readonly login: string;
  /** Whether the person said that this name is theirs. */
  readonly confirmed: boolean;
  /** The one repository, as owner/name. */
  readonly repository: string;
}

interface Standing {
  readonly revoked: boolean;
  readonly endsAtMs: number;
  readonly terms: Readonly<Record<string, unknown>>;
}

/** Everything that the access names, as the Hub lists it. */
const termsFor = (repository: string) => ({
  capabilities: ["health.read", "work.operate", "work.read"],
  repositories: [repository.toLowerCase()],
  fleetScope: "all",
});

const viewerOf = (login: string) => `front:${login.toLowerCase()}`;

function standingIn(value: unknown): Standing {
  if (
    !isRecord(value) ||
    !["active", "revoked"].includes(String(value.status)) ||
    typeof value.expiresAtMs !== "number" ||
    !Array.isArray(value.capabilities) ||
    !Array.isArray(value.repositories) ||
    typeof value.fleetScope !== "string"
  )
    throw new HubInstallError(
      "The Hub's record of this person is not readable",
    );
  const { capabilities, repositories, fleetScope } = value;
  const { forgeLogin, forgeLogins, workIdentities } = value;
  // A name at GitHub or a tracker comes only from someone's own `allow`.
  const names = { forgeLogin, forgeLogins, workIdentities };
  return {
    revoked: value.status === "revoked",
    endsAtMs: value.expiresAtMs,
    terms: {
      capabilities: capabilities.toSorted(),
      repositories: repositories.toSorted(),
      fleetScope,
      ...Object.fromEntries(
        Object.entries(names).filter(([, name]) => name !== undefined),
      ),
    },
  };
}

export function printedJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new HubInstallError("The Hub did not answer with JSON");
  }
}

/** What the Hub has recorded for this person, if anything. */
function readStanding(
  options: HubSourceRunner,
  login: string,
): Standing | undefined {
  const listed = printedJson(
    mustRun(
      options.runner,
      hubCommand(options, ["viewers", options.paths.hubConfig]),
      "Listing who may open the dashboard",
      hubOptions(options),
    ).stdout,
  );
  if (!Array.isArray(listed))
    throw new HubInstallError(
      "The Hub did not list who may open the dashboard",
    );
  const viewer = viewerOf(login);
  const found = listed.find((one) => isRecord(one) && one.viewer === viewer);
  return found === undefined ? undefined : standingIn(found);
}

/** Whether the Hub has a record of this login, also an ended or revoked one.
 * Then nothing is left to ask: no run changes that record. */
export const hasStanding = (options: HubSourceRunner, login: string) =>
  readStanding(options, login) !== undefined;

const scopeFileOf = ({ layout }: AccessOptions) =>
  join(layout.runDir, "dashboard-scope.json");

/** Ask the Hub once. The file with the terms is gone again afterwards. */
function askForAccess(options: AccessOptions): Ran {
  const { paths, hub, login, repository } = options;
  const scope = scopeFileOf(options);
  try {
    writeWhole(scope, JSON.stringify(termsFor(repository)), {
      mode: 0o600,
      uid: hub.uid,
      gid: hub.gid,
    });
    return options.runner(
      hubCommand(options, [
        "allow",
        paths.hubConfig,
        viewerOf(login),
        "--scope",
        scope,
        "--days",
        String(DAYS),
      ]),
      hubOptions(options),
    );
  } finally {
    rmSync(scope, { force: true });
  }
}

/** When the hold that the Hub names ends, or undefined when it names none. */
function holdEnd(refusal: string): number | undefined {
  const end = /^quarantine-active: .* until (\d{4}-\S+Z)$/m.exec(refusal)?.[1];
  return end === undefined
    ? undefined
    : Temporal.Instant.from(end).epochMilliseconds;
}

/** Wait for the end of the hold, and say at the start and every minute how
 * long is left. */
export async function waitFor(endsAtMs: number): Promise<void> {
  let told = Number.POSITIVE_INFINITY;
  for (;;) {
    const seconds = Math.ceil((endsAtMs - now()) / 1_000);
    if (seconds > 0 && Math.ceil(seconds / 60) < told) {
      told = Math.ceil(seconds / 60);
      const rest = String(seconds % 60).padStart(2, "0");
      console.log(
        `Waiting for the six minutes to end (${Math.floor(seconds / 60)}:${rest} left)`,
      );
    }
    await Bun.sleep(1_000);
    if (seconds <= 1) return;
  }
}

const now = () => Temporal.Now.instant().epochMilliseconds;

export const timeOf = (ms: number) =>
  `${Temporal.Instant.fromEpochMilliseconds(ms).toLocaleString("en-GB", {
    timeZone: "UTC",
    dateStyle: "long",
    timeStyle: "short",
  })} UTC`;

const BY_HAND =
  '      To change that, see "Who may open the dashboard" in tools/hub-install/README.md.';

function describe(terms: Standing["terms"]): string {
  const { capabilities, repositories, fleetScope, ...names } = terms;
  const listed = (value: unknown) => [value].flat().join(", ") || "none";
  return [
    `rights ${listed(capabilities)}`,
    `repositories ${listed(repositories)}`,
    `machines ${listed(fleetScope)}`,
    ...Object.keys(names),
  ].join("; ");
}

/** Say what this person has, and until when. */
function sayStanding(
  options: AccessOptions,
  standing: Standing,
  nowMs: number,
) {
  const { login, repository } = options;
  const { revoked, endsAtMs, terms } = standing;
  if (revoked) {
    console.log(
      `  --  ${login} may not open the dashboard: this access was revoked. This run leaves it so.`,
    );
    console.log(BY_HAND);
    return;
  }
  const leftMs = endsAtMs - nowMs;
  const isOurs = isDeepStrictEqual(terms, termsFor(repository));
  const isEnding = leftMs <= LAST_DAYS * DAY_MS;
  if (leftMs <= 0)
    console.log(
      `  --  The access of ${login} to the dashboard ended on ${timeOf(endsAtMs)}. This run does not renew it.`,
    );
  else
    console.log(
      `  ok  ${login} may open the dashboard from another device until ${timeOf(endsAtMs)}`,
    );
  if (isEnding && leftMs > 0)
    console.log(
      `      Days left: ${Math.ceil(leftMs / DAY_MS)}. This run does not renew it.`,
    );
  if (!isOurs)
    console.log(
      `      This is not what this step gives, and it stays as it is: ${describe(terms)}.`,
    );
  if (isEnding || !isOurs) console.log(BY_HAND);
}

/** Give a confirmed person access once, after the Hub's first six minutes, or
 * say what they have already. */
export async function settleAccess(options: AccessOptions): Promise<void> {
  const { login, confirmed, repository } = options;
  // A run that was killed while it asked left its file.
  rmSync(scopeFileOf(options), { force: true });
  for (;;) {
    const standing = readStanding(options, login);
    if (standing !== undefined) return sayStanding(options, standing, now());
    if (!confirmed) return;
    const ran = askForAccess(options);
    if (ran.exitCode === 0) {
      const given = standingIn(printedJson(ran.stdout));
      if (!isDeepStrictEqual(given.terms, termsFor(repository)))
        throw new HubInstallError("The Hub recorded other rights than asked");
      return sayStanding(options, given, now());
    }
    const endsAtMs = holdEnd(ran.stderr);
    if (endsAtMs === undefined)
      throw new HubInstallError(
        `The Hub gave ${login} no access to the dashboard: ${ran.stderr.trim() || "no answer"}`,
      );
    await waitFor(endsAtMs);
  }
}
