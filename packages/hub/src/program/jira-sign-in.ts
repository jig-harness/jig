// Scope: the files of one Jira sign-in through a 3LO app. The sign-in file and
// the app's secret lie in a directory that only the renewing account enters;
// the access-token file and its status lie in the reader's own directory.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  parseToken,
  type StoredToken,
  tokenDigestOf,
  tokenStatusFile,
  tokenText,
} from "@jig/protocol/token-file";
import {
  destination,
  RenewalProblem,
  reasonOf,
  replace,
} from "./credential-files.ts";
import { contractId, exact, fail, list, path } from "./fields.ts";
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

const CALLBACK_PATH = "/sources/jira/callback";
const CLOUD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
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
  readonly signInDirectory: string;
  readonly tokenFile: string;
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
  readonly consentedAt: string;
  readonly refreshToken: string;
  readonly renewedAt: string;
  /** How long the access token of the last renewal lives. */
  readonly lifeSeconds: number;
  /** Which access token came with this refresh token. */
  readonly tokenDigest: string;
  /** Renewals that were begun since the last one that came through. */
  readonly attempt?: { readonly firstAt: string; readonly lastAt: string };
  /** When Atlassian said that the consent has ended. */
  readonly endedAt?: string;
}

function callback(value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    url.href === value &&
    url.pathname === CALLBACK_PATH &&
    url.href === `${url.origin}${CALLBACK_PATH}`
    ? value
    : fail("Invalid callback");
}

const isWithin = (directory: string, file: string) =>
  relative(directory, file).split(sep)[0] !== "..";

/** The reader owns its directory and could replace what lies below it, so
 * neither of the two may hold the other. */
function apart(signIn: string, tokenFile: string): void {
  const real = dirname(destination(join(signIn, "sign-in.json")));
  const reader = dirname(destination(tokenFile));
  if (isWithin(real, reader) || isWithin(reader, real))
    fail("The token file and the sign-in directory lie inside one another");
}

const jiraApp = (value: unknown): JiraApp =>
  value === "read" || value === "write" ? value : fail("Invalid app");

const matching = (pattern: RegExp, field: string) => (value: unknown) =>
  typeof value === "string" && pattern.test(value)
    ? value
    : fail(`Invalid ${field}`);

export function jiraConfig(value: unknown): JiraSignInConfig {
  exact(value, [
    "app",
    "cloudId",
    "clientId",
    "callback",
    "projects",
    "signInDirectory",
    "tokenFile",
  ]);
  const signInDirectory = path(value.signInDirectory);
  const tokenFile = path(value.tokenFile);
  apart(signInDirectory, tokenFile);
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
    signInDirectory,
    tokenFile,
  };
}

const ANY_ACCESS = 0o077;
const WRITE_ACCESS = 0o022;

/** Refuse a directory that is another's, or that gives others this access. */
function assertOwn(
  { signInDirectory }: JiraSignInConfig,
  forbidden: number,
): void {
  const { mode, uid } = statSync(signInDirectory);
  if (uid !== process.geteuid?.() || (mode & forbidden) !== 0)
    throw new RenewalProblem(
      "Only the account that renews may enter the sign-in directory: give it that owner and mode 700",
    );
}

export const signInFile = ({ signInDirectory }: JiraSignInConfig) =>
  join(signInDirectory, "sign-in.json");

/** Nothing in a directory that others write is opened, not even the lock:
 * a link in its place would lead the renewing account to a file of theirs. */
export const assertOnlyWriter = (config: JiraSignInConfig): void =>
  assertOwn(config, WRITE_ACCESS);

/** Neither the Hub nor the dispatcher may enter the directory of the secret. */
export function readClientSecret(config: JiraSignInConfig): string {
  assertOwn(config, ANY_ACCESS);
  let secret = "";
  try {
    secret = readSecretFile(
      join(config.signInDirectory, "client-secret"),
    ).trim();
  } catch {
    // The words below say it without quoting the file.
  }
  if (SECRET.test(secret)) return secret;
  throw new RenewalProblem(
    "The app's secret is missing, or its file client-secret is not private",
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

function isSignIn(value: unknown): value is SignIn {
  if (typeof value !== "object" || value === null) return false;
  const held = value as Partial<SignIn>;
  const { attempt, endedAt } = held;
  return (
    held.version === 1 &&
    TEXTS.every((name) => typeof held[name] === "string") &&
    REFRESH_TOKEN.test(held.refreshToken ?? "") &&
    Number.isSafeInteger(held.lifeSeconds) &&
    [
      held.consentedAt,
      held.renewedAt,
      ...(attempt === undefined ? [] : [attempt?.firstAt, attempt?.lastAt]),
      ...(endedAt === undefined ? [] : [endedAt]),
    ].every(isInstant)
  );
}

/** Undefined when no account has consented on this machine yet. */
export function readSignIn(config: JiraSignInConfig): SignIn | undefined {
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
    held.clientId !== config.clientId
  )
    throw new RenewalProblem("The sign-in file belongs to another site or app");
  return held;
}

export const writeSignIn = (config: JiraSignInConfig, held: SignIn): void =>
  replace(signInFile(config), `${JSON.stringify(held)}\n`);

/** The text of a plain small file. A link or a pipe is not followed. */
function readPlain(file: string): string {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const opened = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(opened);
    return stat.isFile() && stat.size <= MOST_BYTES
      ? readFileSync(opened, "utf8")
      : "";
  } finally {
    closeSync(opened);
  }
}

/** The reader owns this file and may have put anything in its place. */
export function readAccessToken({
  tokenFile,
}: JiraSignInConfig): StoredToken | undefined {
  let held: StoredToken | undefined;
  try {
    held = parseToken(readPlain(tokenFile));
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
  who: Pick<SignIn, "site" | "accountId" | "accountName" | "consentedAt">,
  tokens: Tokens,
): SignIn {
  const held: SignIn = {
    version: 1,
    app: config.app,
    cloudId: config.cloudId,
    clientId: config.clientId,
    site: who.site,
    accountId: who.accountId,
    accountName: who.accountName,
    consentedAt: who.consentedAt,
    refreshToken: tokens.refreshToken,
    renewedAt: Temporal.Now.instant().toString(),
    lifeSeconds: tokens.lifeSeconds,
    tokenDigest: tokenDigestOf(tokens.accessToken),
  };
  writeSignIn(config, held);
  replace(
    config.tokenFile,
    tokenText({ token: tokens.accessToken, endsAt: tokens.endsAt }),
  );
  return held;
}

function textOf(file: string): string | undefined {
  let text: string | undefined;
  try {
    text = readPlain(file);
  } catch (error) {
    void error;
  }
  return text;
}

/** What the page may know, written beside the access token. No secret is in
 * it. A run that changes nothing writes nothing. */
export function recordSignInStatus(
  config: JiraSignInConfig,
  held: SignIn,
  waiting?: string,
): void {
  const ended = held.endedAt;
  const endsAt = readAccessToken(config)?.endsAt;
  const text = `${JSON.stringify({
    kind: "jira",
    state: ended ? "ended" : waiting ? "waiting" : "signed-in",
    app: held.app,
    cloudId: held.cloudId,
    site: held.site,
    accountId: held.accountId,
    accountName: held.accountName,
    consentedAt: held.consentedAt,
    renewedAt: held.renewedAt,
    endsAt: endsAt?.toString(),
    since: ended ?? (waiting ? held.attempt?.firstAt : undefined),
    reason: ended ? "Atlassian ended the consent" : waiting,
  })}\n`;
  const file = tokenStatusFile(config.tokenFile);
  try {
    if (textOf(file) !== text) replace(file, text);
  } catch (error) {
    // The sign-in stands without it.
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
