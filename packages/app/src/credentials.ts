// Scope: which kept token answers for a repository (ADR-0019). One token per
// GitHub account, each naming the owners it answers for; the one that names
// none answers for every owner no other token names. An ambiguous mapping is
// refused rather than chosen between.
import { sameLogin } from "./github.ts";
import { APP_TOKEN } from "./github-sign-in.ts";

/** What a sign-in through the Hub's GitHub App keeps beside its token. */
export interface AppSignIn {
  readonly refreshToken: string;
  readonly expiresAtMs: number;
  readonly refreshExpiresAtMs: number;
}

export interface StoredCredential {
  readonly token: string;
  readonly login: string;
  readonly accountId: number;
  readonly owners: readonly string[];
  /** Who dispatched items are assigned to; empty leaves dispatch off. */
  readonly dispatchTo: string;
  /** Renewed on every save, so a confirmation notices a replaced token. */
  readonly revision: string;
  /** Present for a sign-in through the GitHub App, whose token ends. */
  readonly app?: AppSignIn;
}

const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
/** Only a fine-grained token can be limited to comments and assignments. */
const FINE_GRAINED = /^github_pat_[A-Za-z0-9_]{20,400}$/;

export function isLogin(value: unknown): value is string {
  return typeof value === "string" && LOGIN.test(value);
}

export function isToken(value: unknown): value is string {
  return typeof value === "string" && FINE_GRAINED.test(value);
}

/** Owners as a person writes them, or `undefined` when one is not a name. */
export function parseOwners(text: string): string[] | undefined {
  const owners = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((word) => word.replace(/\/\*$/, "").toLowerCase());
  return owners.every(isLogin) ? [...new Set(owners)] : undefined;
}

export function mappingFault(
  credentials: readonly StoredCredential[],
): string | undefined {
  const owners = new Set<string>();
  const accounts = new Set<string>();
  let open = 0;
  for (const credential of credentials) {
    const login = credential.login.toLowerCase();
    if (accounts.has(login)) return `${login} already has a token here.`;
    accounts.add(login);
    if (credential.owners.length === 0) open += 1;
    for (const owner of credential.owners) {
      if (owners.has(owner))
        return `Another token already answers for ${owner}.`;
      owners.add(owner);
    }
  }
  return open > 1
    ? "Another token already answers for every other owner. Name this token's owners."
    : undefined;
}

export function credentialFor<C extends Pick<StoredCredential, "owners">>(
  credentials: readonly C[],
  repo: string,
): C | undefined {
  const owner = repo.split("/")[0]?.toLowerCase() ?? "";
  return (
    credentials.find(({ owners }) => owners.includes(owner)) ??
    credentials.find(({ owners }) => owners.length === 0)
  );
}

export function withCredential(
  credentials: readonly StoredCredential[],
  next: StoredCredential,
): StoredCredential[] {
  return [
    ...credentials.filter(({ login }) => !sameLogin(login, next.login)),
    next,
  ];
}

function isAppSignIn(value: unknown): value is AppSignIn {
  if (typeof value !== "object" || value === null) return false;
  const { refreshToken, expiresAtMs, refreshExpiresAtMs } = value as Record<
    string,
    unknown
  >;
  return (
    typeof refreshToken === "string" &&
    refreshToken.startsWith("ghr_") &&
    Number.isSafeInteger(expiresAtMs) &&
    Number.isSafeInteger(refreshExpiresAtMs)
  );
}

function isCredential(value: unknown): value is StoredCredential {
  if (typeof value !== "object" || value === null) return false;
  const read = value as Partial<Record<keyof StoredCredential, unknown>>;
  const signedIn = read.app !== undefined;
  return (
    (signedIn
      ? isAppSignIn(read.app) &&
        typeof read.token === "string" &&
        APP_TOKEN.test(read.token)
      : isToken(read.token)) &&
    isLogin(read.login) &&
    Number.isSafeInteger(read.accountId) &&
    Array.isArray(read.owners) &&
    read.owners.every(isLogin) &&
    (read.dispatchTo === "" || isLogin(read.dispatchTo)) &&
    typeof read.revision === "string"
  );
}

/** A stored list, or `undefined` when any entry or the mapping cannot be trusted. */
export function readCredentials(
  value: unknown,
): StoredCredential[] | undefined {
  return Array.isArray(value) &&
    value.every(isCredential) &&
    mappingFault(value) === undefined
    ? value
    : undefined;
}
