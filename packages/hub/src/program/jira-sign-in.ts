// Scope: the files of one Jira sign-in through a 3LO app, all in its folder. Only
// the renewing account reads the sign-in file, the app's secret and the status;
// the access-token file belongs to its reader, who cannot write to the folder.
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import {
  parseToken,
  type StoredToken,
  tokenDigestOf,
  tokenText,
} from "@jig/protocol/token-file";
import { JIRA_CALLBACK_PATH } from "../server/jira-callback-path.ts";
import {
  reasonOf,
  RenewalProblem,
  replace,
  syncDirectory,
} from "./credential-files.ts";
import { contractId, exact, fail, list, path } from "./fields.ts";
import { signInFolder } from "./jira-folder.ts";
import { readSecretFile } from "./secret-file.ts";

/** The app that only reads is the Hub's, the one that writes a dispatcher's. */
export type JiraApp = "read" | "write";

/** What each app may do, and no more. `offline_access` is asked for beside
 * these: it stands for the refresh token. */
export const SCOPES: Readonly<Record<JiraApp, readonly string[]>> = {
  read: ["read:jira-work", "read:jira-user"],
  write: ["read:jira-work", "read:jira-user", "write:jira-work"],
};
export const OFFLINE = "offline_access";

const CLOUD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isCloudId = (value: string): boolean => CLOUD_ID.test(value);
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;
const MOST_PROJECTS = 50;
const MOST_BYTES = 16_384;
const SECRET = /^[\x21-\x7e]{1,4096}$/;
/** What is taken from an answer must also be read back from the file. */
export const REFRESH_TOKEN = /^[\x21-\x7e]{1,8192}$/;

export interface JiraSignInConfig {
  readonly app: JiraApp;
  readonly cloudId: string;
  readonly clientId: string;
  readonly callback: string;
  readonly projects: readonly string[];
  /** The number of the one account that may read the access token. */
  readonly reader: number;
  /** The configuration of the Hub on this machine, which counts the requests
   * and shows a person when the sign-in needs them. */
  readonly hub?: string;
}

export interface Attempt {
  readonly firstAt: string;
  readonly lastAt: string;
  /** When the refresh token was last sent without an answer. */
  readonly lostAt?: string;
  /** How often Atlassian or a check has refused since the first one. */
  readonly refusals?: number;
  /** What the last refusal said. */
  readonly refusal?: string;
}

/** The sign-in file. It alone holds the refresh token. */
export interface SignIn {
  readonly version: 1;
  readonly app: JiraApp;
  readonly cloudId: string;
  readonly clientId: string;
  readonly site: string;
  readonly accountId: string;
  readonly accountName: string;
  /** The accounts that this sign-in had before, the last one at the end. What
   * they did in Jira stays the Hub's own. */
  readonly earlierAccounts?: readonly string[] | undefined;
  readonly consentedAt: string;
  /** The served projects that this consent was checked against. */
  readonly projects: readonly string[];
  readonly refreshToken: string;
  readonly renewedAt: string;
  /** How long the access token of the last renewal lives. */
  readonly lifeSeconds: number;
  /** Which access token came with this refresh token. */
  readonly tokenDigest: string;
  /** Renewals in a row that came before half of the token's life was over,
   * because the reader had no token. */
  readonly early?: number;
  /** Renewals that were begun since the last one that came through. */
  readonly attempt?: Attempt;
  /** When Atlassian said that the consent has ended. */
  readonly endedAt?: string;
}

function callback(value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    url.href === value &&
    url.href === `${url.origin}${JIRA_CALLBACK_PATH}`
    ? value
    : fail("Invalid callback");
}

const MOST_ACCOUNT = 2 ** 32 - 2;
const account = (value: unknown): number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MOST_ACCOUNT
    ? value
    : fail("Invalid reader");

const jiraApp = (value: unknown): JiraApp =>
  value === "read" || value === "write" ? value : fail("Invalid app");

const matching = (pattern: RegExp, field: string) => (value: unknown) =>
  typeof value === "string" && pattern.test(value)
    ? value
    : fail(`Invalid ${field}`);

export function jiraConfig(given: unknown): JiraSignInConfig {
  const { hub, ...value } = Object(given) as Record<string, unknown>;
  exact(value, [
    "app",
    "cloudId",
    "clientId",
    "callback",
    "projects",
    "reader",
  ]);
  return {
    app: jiraApp(value.app),
    cloudId: matching(CLOUD_ID, "cloudId")(value.cloudId),
    clientId: contractId(value.clientId, "clientId"),
    callback: callback(value.callback),
    projects: list(
      value.projects,
      "projects",
      MOST_PROJECTS,
      matching(PROJECT_KEY, "project key"),
      (key) => key,
    ),
    reader: account(value.reader),
    ...(hub === undefined ? {} : { hub: path(hub) }),
  };
}

type Named = Pick<JiraSignInConfig, "app" | "cloudId">;
export const folderOf = ({ app, cloudId }: Named): string =>
  signInFolder(cloudId, app);
export const signInFile = (config: Named): string =>
  join(folderOf(config), "sign-in.json");
export const tokenFile = (config: Named): string =>
  join(folderOf(config), "token");

/** The reader must not go on with a token that would not be handed on now. What
 * a write that was cut short left of one goes as well. */
export function takeTokenAway(config: JiraSignInConfig): void {
  const file = tokenFile(config);
  for (const name of [file, `${file}.next`]) rmSync(name, { force: true });
  syncDirectory(folderOf(config));
}

const isSameList = (one: readonly string[], other: readonly string[]) =>
  one.length === other.length && one.every((key) => other.includes(key));

/** Whether the consent was checked against the projects that are served now. */
export const servesSameProjects = (
  { projects }: JiraSignInConfig,
  held: SignIn,
): boolean => isSameList(projects, held.projects);

export const CLIENT_SECRET = "client-secret";
/** The secret of the app that another account consents to. It takes the other
 * one's place once that consent is kept. */
export const NEW_CLIENT_SECRET = "new-client-secret";

export function readClientSecret(
  config: JiraSignInConfig,
  name = CLIENT_SECRET,
): string {
  let secret = "";
  try {
    secret = readSecretFile(join(folderOf(config), name)).trim();
  } catch {
    // The words below say it without quoting the file.
  }
  if (SECRET.test(secret)) return secret;
  throw new RenewalProblem(
    `The app's secret is missing, or its file ${name} is not private`,
  );
}

const TEXTS = [
  "app",
  "cloudId",
  "clientId",
  "site",
  "accountId",
  "accountName",
  "consentedAt",
  "refreshToken",
  "renewedAt",
  "tokenDigest",
] as const;

function isInstant(value: unknown): boolean {
  let instant: Temporal.Instant | undefined;
  try {
    instant = Temporal.Instant.from(String(value));
  } catch (error) {
    void error;
  }
  return instant !== undefined;
}

const isTexts = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

const isCount = (value: unknown) =>
  value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0);

function isAttempt(attempt: Attempt | undefined): boolean {
  if (attempt === undefined) return true;
  if (typeof attempt !== "object" || attempt === null) return false;
  const { firstAt, lastAt, lostAt = lastAt } = attempt;
  return (
    [firstAt, lastAt, lostAt].every(isInstant) &&
    isCount(attempt.refusals) &&
    ["string", "undefined"].includes(typeof attempt.refusal)
  );
}

function isSignIn(value: unknown): value is SignIn {
  if (typeof value !== "object" || value === null) return false;
  const held = value as Partial<SignIn>;
  const { attempt, early, earlierAccounts = [], endedAt, projects } = held;
  return (
    held.version === 1 &&
    TEXTS.every((name) => typeof held[name] === "string") &&
    REFRESH_TOKEN.test(held.refreshToken ?? "") &&
    isTexts(projects) &&
    isTexts(earlierAccounts) &&
    Number.isSafeInteger(held.lifeSeconds) &&
    isCount(early) &&
    isAttempt(attempt) &&
    [
      held.consentedAt,
      held.renewedAt,
      ...(endedAt === undefined ? [] : [endedAt]),
    ].every(isInstant)
  );
}

/** Undefined when no account has consented on this machine yet. Another account
 * may come with an app of its own, so its change takes the sign-in of `anyClient`. */
export function readSignIn(
  config: JiraSignInConfig,
  { anyClient = false } = {},
): SignIn | undefined {
  const file = signInFile(config);
  if (!existsSync(file)) return undefined;
  // A disk that does not read is no damaged file, which the operator removes.
  const text = readFileSync(file, "utf8");
  let held: unknown;
  try {
    held = JSON.parse(text);
  } catch {
    // What the parser says could quote the refresh token.
  }
  if (!isSignIn(held))
    throw new RenewalProblem(
      "The sign-in file is damaged: remove it, then run consent-jira with --account and the ID of the account made for the Hub",
    );
  if (
    held.app !== config.app ||
    held.cloudId !== config.cloudId ||
    (!anyClient && held.clientId !== config.clientId)
  )
    throw new RenewalProblem("The sign-in file belongs to another site or app");
  return held;
}

export const writeSignIn = (config: JiraSignInConfig, held: SignIn): void =>
  replace(signInFile(config), `${JSON.stringify(held)}\n`);

/** The reader owns this file and may have written anything into it. */
export function readAccessToken(
  config: JiraSignInConfig,
): StoredToken | undefined {
  const file = tokenFile(config);
  let held: StoredToken | undefined;
  try {
    if (statSync(file).size <= MOST_BYTES)
      held = parseToken(readFileSync(file, "utf8"));
  } catch (error) {
    // A file that cannot be read is replaced.
    void error;
  }
  return held;
}

export interface Tokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly lifeSeconds: number;
  readonly endsAt: Temporal.Instant;
}

/** The refresh token first: a token that is not on disk is never used. A stop
 * between the two files leaves an access token that does not belong to the
 * sign-in file, which makes the next renewal due at once. */
export function keep(
  config: JiraSignInConfig,
  who: Pick<
    SignIn,
    "site" | "accountId" | "accountName" | "consentedAt" | "earlierAccounts"
  >,
  tokens: Tokens,
  early = 0,
): SignIn {
  const held: SignIn = {
    version: 1,
    app: config.app,
    cloudId: config.cloudId,
    clientId: config.clientId,
    site: who.site,
    accountId: who.accountId,
    accountName: who.accountName,
    ...(who.earlierAccounts?.length
      ? { earlierAccounts: who.earlierAccounts }
      : {}),
    consentedAt: who.consentedAt,
    projects: config.projects,
    refreshToken: tokens.refreshToken,
    renewedAt: Temporal.Now.instant().toString(),
    lifeSeconds: tokens.lifeSeconds,
    tokenDigest: tokenDigestOf(tokens.accessToken),
    ...(early > 0 ? { early } : {}),
  };
  writeSignIn(config, held);
  replace(
    tokenFile(config),
    tokenText({ token: tokens.accessToken, endsAt: tokens.endsAt }),
    config.reader,
  );
  return held;
}

/** How the sign-in stands. `waiting` passes by itself; `refused` and `ended`
 * need a person. */
export interface Standing {
  readonly state: "signed-in" | "waiting" | "refused" | "ended";
  readonly since?: string | undefined;
  readonly reason?: string;
}

export const needsPerson = (state: unknown): boolean =>
  state !== "signed-in" && state !== "waiting";

const statusFile = (config: Named) => join(folderOf(config), "status.json");

/** What the last run wrote down, without a secret, or undefined. */
export function recordedStatus(
  config: Named,
): Readonly<Record<string, unknown>> | undefined {
  const file = statusFile(config);
  return existsSync(file)
    ? Object(JSON.parse(readFileSync(file, "utf8")))
    : undefined;
}

/** A sign-in without a status is still being set up. */
export function recordedState(config: Named): unknown {
  const status = recordedStatus(config);
  return status === undefined ? "waiting" : status.state;
}

/** An earlier status must not go on saying that all is well. A full disk still
 * empties a file, and an empty status counts as one that needs a person. */
export function emptyStatus(config: Named): void {
  try {
    closeSync(openSync(statusFile(config), "w", 0o600));
  } catch (error) {
    // Then nobody writes in this folder, which counts as well.
    void error;
  }
}

/** The standing beside the sign-in. No secret is in it. A run that changes
 * nothing writes nothing. */
export function recordStanding(
  config: JiraSignInConfig,
  held: SignIn | undefined,
  { state, since, reason }: Standing,
): void {
  const text = `${JSON.stringify({
    state,
    since,
    reason,
    app: config.app,
    cloudId: config.cloudId,
    site: held?.site,
    accountId: held?.accountId,
    accountName: held?.accountName,
    consentedAt: held?.consentedAt,
    renewedAt: held?.renewedAt,
    endsAt: readAccessToken(config)?.endsAt?.toString(),
  })}\n`;
  const file = statusFile(config);
  try {
    if (!existsSync(file) || readFileSync(file, "utf8") !== text)
      replace(file, text);
  } catch (error) {
    // The sign-in stands without it.
    emptyStatus(config);
    console.error(
      JSON.stringify({
        event: "jira-sign-in-status-not-written",
        file,
        reason: reasonOf(error),
      }),
    );
    process.exitCode = 1;
  }
}
