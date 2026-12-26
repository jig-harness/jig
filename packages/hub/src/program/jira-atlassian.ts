// Scope: what the Jira sign-in asks Atlassian: the two token requests of a 3LO
// app, and the read-only requests that say what a new token may reach. No text
// of an answer is ever repeated in an error.
import { PassingProblem, RenewalProblem } from "./credential-files.ts";
import {
  type JiraSignInConfig,
  OFFLINE,
  PROJECT_KEY,
  REFRESH_TOKEN,
  SCOPES,
  type Tokens,
} from "./jira-sign-in.ts";

const TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const API = "https://api.atlassian.com";
export const REQUEST_MS = 15_000;
/** No longer than the reader of the token file takes. */
const ACCESS_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const MOST_ANSWER_BYTES = 4 * 1_024 * 1_024;
const LONGEST_LIFE_SECONDS = 86_400;
/** All checks of one token together. The sign-in is locked meanwhile. */
export const CHECKS_MS = 30_000;
/** Fifty served projects fit on one page. */
const MOST_PAGES = 10;
const MOST_NAME = 128;

/** No usable answer came, so the request may have been carried out. */
export class LostAnswer extends PassingProblem {}
/** Atlassian takes this sign-in no longer, or not this app. */
export class SignInRefused extends RenewalProblem {}
/** The token may do more or less than was set up, or for somebody else. */
export class AccessRefused extends RenewalProblem {}
/** The refresh token or the code is worth nothing any more. */
export class ConsentEnded extends RenewalProblem {}
/** The refresh token was replaced, but the access token beside it is not one
 * to hand on. The new refresh token must be kept: the old one is used up. */
export class OnlyRefreshToken extends PassingProblem {
  readonly refreshToken: string;
  /** Set where the answer itself says that the token is not as set up. */
  readonly isRefused: boolean;
  constructor(reason: string, refreshToken: string, isRefused = false) {
    super(reason);
    this.refreshToken = refreshToken;
    this.isRefused = isRefused;
  }
}

/** Asked before each request. It throws where none may be sent now. */
export type Admit = () => Promise<void>;
const always: Admit = () => Promise.resolve();

/** Where `invalid_grant` says that the consent is over. */
const ENDS_CONSENT: readonly number[] = [400, 401, 403];

/** A refusal that a later try alone does not change. */
const isFinal = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

/** The answer's text, as long as it is no longer than any that is expected. */
async function textOf(response: Response): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MOST_ANSWER_BYTES)
      throw new LostAnswer("Atlassian sent too much");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function ask(
  url: string,
  init: RequestInit,
  end?: AbortSignal,
): Promise<{ readonly status: number; readonly body: unknown }> {
  let status: number;
  let text: string;
  const deadline = AbortSignal.timeout(REQUEST_MS);
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: end ? AbortSignal.any([deadline, end]) : deadline,
    });
    ({ status } = response);
    text = await textOf(response);
  } catch (error) {
    throw error instanceof LostAnswer
      ? error
      : new LostAnswer("Atlassian did not answer");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Some refusals are no JSON. Their status says enough.
  }
  return { status, body };
}

const fields = (value: unknown) => Object(value) as Record<string, unknown>;

/** `offline_access` need not be named: the refresh token proves it. */
function areScopes(config: JiraSignInConfig, scopes: readonly unknown[]) {
  const granted = new Set(scopes.filter((scope) => scope !== OFFLINE));
  const expected = SCOPES[config.app];
  return (
    granted.size === expected.length &&
    expected.every((scope) => granted.has(scope))
  );
}

export type TokenGrant =
  | { readonly grant_type: "refresh_token"; readonly refresh_token: string }
  | {
      readonly grant_type: "authorization_code";
      readonly code: string;
      readonly redirect_uri: string;
      readonly code_verifier: string;
    };

/** Trade a refresh token or a consent's code for a pair of tokens. */
export async function requestTokens(
  config: JiraSignInConfig,
  secret: string,
  grant: TokenGrant,
): Promise<Tokens> {
  const askedAt = Temporal.Now.instant();
  const { status, body } = await ask(TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      ...grant,
      client_id: config.clientId,
      client_secret: secret,
    }),
  });
  const {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: lifeSeconds,
    scope,
    error,
  } = fields(body);
  if (error === "invalid_grant" && ENDS_CONSENT.includes(status))
    throw new ConsentEnded("Atlassian ended the consent");
  if (isFinal(status)) throw new SignInRefused(`Atlassian answered ${status}`);
  if (status !== 200) throw new PassingProblem(`Atlassian answered ${status}`);
  if (refreshToken === undefined && grant.grant_type === "authorization_code")
    throw new RenewalProblem("Atlassian gave no refresh token");
  if (typeof refreshToken !== "string" || !REFRESH_TOKEN.test(refreshToken))
    throw new LostAnswer("Atlassian's answer holds no pair of tokens");
  // Atlassian documents the field for both requests, so one without it is odd.
  // Before the token: wrong scopes count whatever else cannot be used.
  if (typeof scope !== "string" || !areScopes(config, scope.split(" ")))
    throw new OnlyRefreshToken(
      "The app's scopes are not the ones set up",
      refreshToken,
      true,
    );
  if (
    typeof accessToken !== "string" ||
    !ACCESS_TOKEN.test(accessToken) ||
    typeof lifeSeconds !== "number" ||
    !Number.isSafeInteger(lifeSeconds) ||
    lifeSeconds <= 0 ||
    lifeSeconds > LONGEST_LIFE_SECONDS
  )
    throw new OnlyRefreshToken(
      "Atlassian's answer holds no access token that can be used",
      refreshToken,
    );
  return {
    accessToken,
    refreshToken,
    lifeSeconds,
    endsAt: askedAt.add({ seconds: lifeSeconds }),
  };
}

export interface Account {
  readonly site: string;
  readonly accountId: string;
  readonly accountName: string;
}

const printable = (value: unknown, fallback: string) =>
  (typeof value === "string" ? value : fallback)
    .replace(/\p{C}/gu, "")
    .slice(0, MOST_NAME);

const SITE_RIGHT = "ADMINISTER";
/** What a write token must not be able to do in any project. The scope to write
 * issues includes deleting them, so only the account's rights keep it from that.
 * What an account may do to its own comments, files and work logs is left. */
const PROJECT_RIGHTS = [
  "ADMINISTER_PROJECTS",
  "DELETE_ISSUES",
  "DELETE_ALL_COMMENTS",
  "DELETE_ALL_ATTACHMENTS",
  "DELETE_ALL_WORKLOGS",
];

/** Without a project, Jira answers whether the account has a right in any. */
function assertNoRight(app: JiraSignInConfig["app"], body: unknown): void {
  const permissions = fields(fields(body).permissions);
  const mayHave = (right: string) =>
    fields(permissions[right]).havePermission !== false;
  if (mayHave(SITE_RIGHT))
    throw new AccessRefused(
      "This account administers the site, or Jira does not say that it does not",
    );
  const right = app === "write" ? PROJECT_RIGHTS.find(mayHave) : undefined;
  if (right !== undefined)
    throw new AccessRefused(
      `This account has the right ${right} in a project, or Jira does not say that it does not`,
    );
}

/** Refuse a token that reaches another site, may do more or less than was set
 * up, or belongs to an account with rights that the Hub must not have. */
export async function checkAccess(
  config: JiraSignInConfig,
  { accessToken }: Tokens,
  admit: Admit = always,
): Promise<Account> {
  const end = AbortSignal.timeout(CHECKS_MS);
  const read = async (address: string): Promise<unknown> => {
    await admit();
    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
    };
    const { status, body } = await ask(`${API}${address}`, { headers }, end);
    const reason = `Jira answered ${status} to the setup check`;
    if (isFinal(status)) throw new AccessRefused(reason);
    if (status !== 200) throw new PassingProblem(reason);
    return body;
  };
  const jira = `/ex/jira/${config.cloudId}/rest/api/3`;

  const sites = await read("/oauth/token/accessible-resources");
  const [site] = Array.isArray(sites) ? sites.map(fields) : [];
  if (
    !Array.isArray(sites) ||
    sites.length !== 1 ||
    site?.id !== config.cloudId
  )
    throw new AccessRefused(
      "The consent does not reach exactly the configured site",
    );
  if (!Array.isArray(site.scopes) || !areScopes(config, site.scopes))
    throw new AccessRefused(
      `The app's scopes are not the ones set up: ${SCOPES[config.app].join(" ")}`,
    );

  const { accountId, displayName } = fields(await read(`${jira}/myself`));
  if (typeof accountId !== "string" || !/^[\w:.-]{1,128}$/.test(accountId))
    throw new AccessRefused("Jira does not say which account consented");

  const rights = [
    SITE_RIGHT,
    ...(config.app === "write" ? PROJECT_RIGHTS : []),
  ];
  assertNoRight(
    config.app,
    await read(`${jira}/mypermissions?permissions=${rights.join()}`),
  );

  await checkProjects(config, (at) =>
    read(`${jira}/project/search?maxResults=50&startAt=${at}`),
  );
  return {
    site: printable(site.url, config.cloudId),
    accountId,
    accountName: printable(displayName, accountId),
  };
}

/** The keys on one page, none of which the Hub does not serve. */
function servedKeys(
  values: readonly unknown[],
  projects: readonly string[],
): readonly string[] {
  return values.map((value) => {
    const { key } = fields(value);
    const name =
      typeof key === "string" && PROJECT_KEY.test(key) ? key : "a project";
    if (projects.includes(name)) return name;
    throw new AccessRefused(
      `This account reaches ${name}, which the Hub does not serve`,
    );
  });
}

/** Whether what a page says of its place in the list fits what it holds. */
function isPageAt(at: number, page: Record<string, unknown>): boolean {
  const { values, isLast, startAt = at, total, nextPage } = page;
  if (!Array.isArray(values) || startAt !== at) return false;
  const next = at + values.length;
  return isLast === true
    ? nextPage === undefined && (total === undefined || total === next)
    : isLast === false && (total === undefined || Number(total) > next);
}

/** The account reaches the served projects, and no other. */
async function checkProjects(
  { projects }: JiraSignInConfig,
  page: (at: number) => Promise<unknown>,
): Promise<void> {
  const reached = new Set<string>();
  let at = 0;
  for (let pages = 0; pages < MOST_PAGES; pages += 1) {
    const answer = fields(await page(at));
    if (!isPageAt(at, answer)) break;
    const values = answer.values as readonly unknown[];
    for (const key of servedKeys(values, projects)) reached.add(key);
    at += values.length;
    if (answer.isLast === true) {
      const missing = projects.find((key) => !reached.has(key));
      if (missing === undefined) return;
      throw new AccessRefused(`This account does not reach ${missing}`);
    }
    if (values.length === 0) break;
  }
  throw new AccessRefused("Jira does not say which projects are reached");
}
