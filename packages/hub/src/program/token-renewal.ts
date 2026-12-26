// Scope: `renew-tokens`, which a timer of the host starts. Its configuration
// names one Jira sign-in, which jira-renewal.ts keeps, or one GitHub App. It
// trades the App's key for installation tokens that last an hour, and replaces
// the files that the Hub and the host's publisher read them from. Each owner that
// installed the App is an installation of its own, with its own files. Only this
// program ever has the key: systemd hands it to the unit as a credential, and
// neither the key nor a token is in anything it prints.
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseToken,
  permissionsFile,
  permissionsText,
  type StoredToken,
  type TokenRenewalStatus,
  tokenRenewalStatusText,
  tokenStatusFile,
  type TokenPermissions,
  tokenText,
} from "@jig/protocol/token-file";
import {
  destination,
  reasonOf,
  RenewalProblem,
  replace,
  takeTurn,
} from "./credential-files.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { contractId, exact, fail, forgeName, list, path } from "./fields.ts";
import { SIGN_INS } from "./jira-folder.ts";
import { renewJira } from "./jira-renewal.ts";
import { jiraConfig, type JiraSignInConfig } from "./jira-sign-in.ts";

/** The name of the credential in the unit. */
const KEY = "app-key";
const API = "https://api.github.com";
const REQUEST_MS = 15_000;
/** Longer than another renewal of the same file can take. */
const TURN_MS = 30_000;
const MOST = 50;

type Permissions = Readonly<Record<string, "read" | "write">>;

interface TokenRequest {
  /** The file that gets the token. Its directory's owner owns it too. */
  readonly file: string;
  readonly repositories: readonly string[];
  readonly permissions: Permissions;
}

interface Installation {
  readonly installationId: string;
  readonly tokens: readonly TokenRequest[];
}

interface RenewalConfig {
  readonly appId: string;
  readonly installations: readonly Installation[];
}

const same = (value: string) => value;

function permissions(value: unknown): Permissions {
  const entries = Object.entries(Object(value) as Record<string, unknown>);
  return entries.length > 0 &&
    entries.every(
      ([name, level]) =>
        /^[a-z_]{1,64}$/.test(name) && (level === "read" || level === "write"),
    )
    ? (Object.fromEntries(entries) as Permissions)
    : fail("Invalid permissions");
}

function tokenRequest(value: unknown): TokenRequest {
  exact(value, ["file", "repositories", "permissions"]);
  return {
    file: path(value.file),
    repositories: list(
      value.repositories,
      "repositories",
      MOST,
      (name) => forgeName(name, "repository name"),
      same,
    ),
    permissions: permissions(value.permissions),
  };
}

function installation(value: unknown): Installation {
  exact(value, ["installationId", "tokens"]);
  return {
    installationId: contractId(value.installationId, "installationId"),
    tokens: list(
      value.tokens,
      "tokens",
      MOST,
      tokenRequest,
      ({ file }) => file,
    ),
  };
}

/** Every file touched by renewing `dest`: the token, its lock, its permissions and status sidecars, and their staging paths. */
function renewalPaths(dest: string): readonly string[] {
  const written = [dest, permissionsFile(dest), tokenStatusFile(dest)];
  return [`${dest}.lock`, ...written.flatMap((path) => [path, `${path}.next`])];
}

/** One installation, or `installations` with one per owner. A file belongs to
 * one installation only, no token destination may collide with another's
 * sidecar, lock or staging path, and none lies among the Jira sign-ins. */
function githubConfig(value: Record<string, unknown>): RenewalConfig {
  const { appId, installations, ...one } = value;
  if (installations !== undefined) exact(one, []);
  const listed =
    installations === undefined
      ? [installation(one)]
      : list(
          installations,
          "installations",
          MOST,
          installation,
          ({ installationId }) => installationId,
        );
  const owned = new Set<string>();
  for (const { tokens } of listed)
    for (const { file: raw } of tokens)
      for (const path of renewalPaths(destination(raw))) {
        if (owned.has(path) || path.startsWith(`${SIGN_INS}/`))
          fail(
            "A token file or its renewal files collide with another entry or lie among the Jira sign-ins",
          );
        owned.add(path);
      }
  return { appId: contractId(appId, "appId"), installations: listed };
}

/** A file with `jira` names one Jira sign-in, any other one GitHub App. */
function readConfig(file: string): RenewalConfig | JiraSignInConfig {
  const value = Object(JSON.parse(readFileSync(file, "utf8")));
  if (!Object.hasOwn(value, "jira")) return githubConfig(value);
  exact(value, ["jira"]);
  return jiraConfig(value.jira);
}

function readKey(): KeyObject {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory)
    throw new RenewalProblem("Only its systemd unit gives this command a key");
  try {
    const key = createPrivateKey(readFileSync(join(directory, KEY), "utf8"));
    if (key.asymmetricKeyType === "rsa") return key;
  } catch {
    // What the parser says could quote the key.
  }
  throw new RenewalProblem("The App's key is missing or is no RSA private key");
}

const part = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** The App's own sign-in, which GitHub takes for ten minutes at most. */
function appToken(appId: string, key: KeyObject): string {
  const now = Math.floor(Temporal.Now.instant().epochMilliseconds / 1_000);
  const claims = { iat: now - 60, exp: now + 540, iss: appId };
  const signed = `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}`;
  const signature = sign("sha256", Buffer.from(signed), key);
  return `${signed}.${signature.toString("base64url")}`;
}

/** Permissions explicitly granted in GitHub's response; empty (fail-closed) when omitted or invalid. */
function grantedPermissions(value: unknown): TokenPermissions {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return {};
  const entries = Object.entries(value as Record<string, unknown>);
  if (
    entries.length === 0 ||
    !entries.every(
      ([name, level]) =>
        /^[a-z_]{1,64}$/.test(name) &&
        (level === "read" || level === "write" || level === "admin"),
    )
  )
    return {};
  return Object.fromEntries(entries) as TokenPermissions;
}

/** Ask GitHub for one token. No text of its answer is ever repeated. */
async function ask(
  appId: string,
  installationId: string,
  { repositories, permissions }: TokenRequest,
  key: KeyObject,
): Promise<Required<StoredToken> & { readonly permissions: TokenPermissions }> {
  let status: number;
  let body: { token?: unknown; expires_at?: unknown; permissions?: unknown };
  try {
    const response = await fetch(
      `${API}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${appToken(appId, key)}`,
          "Content-Type": "application/json",
          "User-Agent": "jig-hub",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({ repositories, permissions }),
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_MS),
      },
    );
    ({ status } = response);
    body = status === 201 ? Object(await response.json()) : {};
  } catch {
    throw new RenewalProblem("GitHub did not answer");
  }
  if (status !== 201) throw new RenewalProblem(`GitHub answered ${status}`);
  const { token, expires_at: end } = body;
  const stored =
    typeof token === "string" && typeof end === "string"
      ? parseToken(`${token}\n${end}`)
      : undefined;
  if (!stored?.endsAt)
    throw new RenewalProblem("GitHub's answer holds no token with an end");
  return {
    token: stored.token,
    endsAt: stored.endsAt,
    permissions: grantedPermissions(body.permissions),
  };
}

/** When the token in use ends, as far as its file says. */
function parsedEndOf(file: string): Temporal.Instant | undefined {
  let endsAt: Temporal.Instant | undefined;
  try {
    endsAt = parseToken(readFileSync(file, "utf8"))?.endsAt;
  } catch (error) {
    void error;
  }
  return endsAt;
}

/** Write the non-secret renewal result beside the token file. The renewal
 * stands without it: the Hub also sees by the token's own end that none came. */
function recordStatus(file: string, status: TokenRenewalStatus): void {
  try {
    replace(tokenStatusFile(file), tokenRenewalStatusText(status));
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "github-token-status-not-written",
        file,
        reason: reasonOf(error),
      }),
    );
    process.exitCode = 1;
  }
}

export async function renewTokens(args: readonly string[]): Promise<void> {
  let config: RenewalConfig | JiraSignInConfig;
  try {
    const [file] = args;
    if (file === undefined || args.length !== 1)
      throw new Refusal("invalid-configuration", undefined, "name one file");
    config = checked("invalid-configuration", () => readConfig(file));
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
    return;
  }
  if ("cloudId" in config) await renewJira(config);
  else await renewGithub(config);
}

/** Renew every token of every installation. One that fails leaves its file as
 * it is, and the others go on, also those of the other installations. */
async function renewGithub(config: RenewalConfig): Promise<void> {
  for (const { installationId, tokens } of config.installations)
    for (const request of tokens) {
      const { file } = request;
      try {
        const key = readKey();
        using _turn = takeTurn(file, TURN_MS);
        const token = await ask(config.appId, installationId, request, key);
        replace(file, tokenText(token));
        replace(
          permissionsFile(file),
          permissionsText(token.token, token.endsAt, token.permissions),
        );
        console.log(
          JSON.stringify({
            event: "github-token-renewed",
            installationId,
            file,
            endsAt: String(token.endsAt),
          }),
        );
        recordStatus(file, {
          ok: true,
          checkedAt: Temporal.Now.instant(),
          endsAt: token.endsAt,
        });
      } catch (error) {
        const reason = reasonOf(error);
        const currentEnd = parsedEndOf(file);
        recordStatus(file, {
          ok: false,
          checkedAt: Temporal.Now.instant(),
          ...(currentEnd ? { endsAt: currentEnd } : {}),
          reason,
        });
        console.error(
          JSON.stringify({
            event: "github-token-renewal-failed",
            installationId,
            file,
            reason,
            currentTokenEndsAt: String(currentEnd ?? "unknown"),
          }),
        );
        process.exitCode = 1;
      }
    }
}
