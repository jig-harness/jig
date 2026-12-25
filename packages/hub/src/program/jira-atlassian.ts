// Scope: what the Jira sign-in asks Atlassian: the two token requests of a 3LO
// app, and the read-only requests that say what a new token may reach. No text
// of an answer is ever repeated in an error.
import { RenewalProblem } from "./credential-files.ts";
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
/** Fifty served projects fit on one page. The sign-in is locked during these
 * checks, so all of them must end well within the ten minutes. */
const MOST_PAGES = 10;
const MOST_NAME = 128;

/** No usable answer came, so the request may have been carried out. */
export class LostAnswer extends RenewalProblem {}
/** The refresh token or the code is worth nothing any more. */
export class ConsentEnded extends RenewalProblem {}
/** The refresh token was replaced, but the access token beside it is not one
 * to hand on. The new refresh token must be kept: the old one is used up. */
export class OnlyRefreshToken extends RenewalProblem {
  readonly refreshToken: string;
  constructor(reason: string, refreshToken: string) {
    super(reason);
    this.refreshToken = refreshToken;
  }
}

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
): Promise<{ readonly status: number; readonly body: unknown }> {
  let status: number;
  let text: string;
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_MS),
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
  if (error === "invalid_grant" && status >= 400 && status < 500)
    throw new ConsentEnded("Atlassian ended the consent");
  if (status !== 200) throw new RenewalProblem(`Atlassian answered ${status}`);
  if (refreshToken === undefined && grant.grant_type === "authorization_code")
    throw new RenewalProblem("Atlassian gave no refresh token");
  if (typeof refreshToken !== "string" || !REFRESH_TOKEN.test(refreshToken))
    throw new LostAnswer("Atlassian's answer holds no pair of tokens");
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
  const isAsSetUp =
    scope === undefined ||
    (typeof scope === "string" && areScopes(config, scope.split(" ")));
  if (!isAsSetUp)
    throw new OnlyRefreshToken(
      "The app's scopes are not the ones set up",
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

/** Refuse a token that reaches another site, may do more or less than was set
 * up, or belongs to an account with rights that the Hub must not have. */
export async function checkAccess(
  config: JiraSignInConfig,
  { accessToken }: Tokens,
): Promise<Account> {
  const read = async (address: string): Promise<unknown> => {
    const { status, body } = await ask(`${API}${address}`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (status !== 200)
      throw new RenewalProblem(`Jira answered ${status} to the setup check`);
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
    throw new RenewalProblem(
      "The consent does not reach exactly the configured site",
    );
  if (!Array.isArray(site.scopes) || !areScopes(config, site.scopes))
    throw new RenewalProblem(
      `The app's scopes are not the ones set up: ${SCOPES[config.app].join(" ")}`,
    );

  const { accountId, displayName } = fields(await read(`${jira}/myself`));
  if (typeof accountId !== "string" || !/^[\w:.-]{1,128}$/.test(accountId))
    throw new RenewalProblem("Jira does not say which account consented");

  const { permissions } = fields(
    await read(`${jira}/mypermissions?permissions=ADMINISTER`),
  );
  if (fields(fields(permissions).ADMINISTER).havePermission !== false)
    throw new RenewalProblem(
      "This account administers the site, or Jira does not say that it does not",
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
    throw new RenewalProblem(
      `This account reaches ${name}, which the Hub does not serve`,
    );
  });
}

/** The account reaches the served projects, and no other. */
async function checkProjects(
  { projects }: JiraSignInConfig,
  page: (at: number) => Promise<unknown>,
): Promise<void> {
  const reached = new Set<string>();
  let at = 0;
  for (let pages = 0; pages < MOST_PAGES; pages += 1) {
    const { values, isLast } = fields(await page(at));
    if (!Array.isArray(values)) break;
    for (const key of servedKeys(values, projects)) reached.add(key);
    at += values.length;
    if (isLast === true) {
      const missing = projects.find((key) => !reached.has(key));
      if (missing === undefined) return;
      throw new RenewalProblem(`This account does not reach ${missing}`);
    }
    if (values.length === 0) break;
  }
  throw new RenewalProblem("Jira does not say which projects are reached");
}
