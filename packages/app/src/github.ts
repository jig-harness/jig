// Scope: the page's one door to GitHub (ADR-0021, ADR-0023). Every personal
// read and write goes to the fixed API origin below, built from identities
// and never from a URL the Hub, a record or a comment carries. A redirect is
// refused, so the credential reaches no other host.
import { SignInEnded } from "./github-sign-in.ts";
import { boundedBody, ViewerError } from "./protocol.ts";
import { utcText, wallNow } from "./wall-time.ts";

const GITHUB_API = "https://api.github.com";
const DEADLINE_MS = 20_000;
const RESPONSE_BYTES = 4_194_304;
/** How long one reading of the credential's balance may admit an act. */
const BALANCE_MS = 5 * 60_000;
/** The share of the limit kept for the person's other work (`load.forge_floor`). */
const BALANCE_FLOOR = 0.1;
const PAGE_SIZE = 100;
const PAGES_MAX = 5;
/** The most requests one confirmed act makes after its admission: the account,
 * the target, a full list and the write. */
export const CONFIRM_RESERVE = 2 + PAGES_MAX + 1;

export type GitHubFailure =
  | "unreachable"
  | "rate-limited"
  | "unauthorized"
  | "not-found"
  | "invalid"
  | "rejected"
  | "not-assignable"
  | "server-fault"
  | "signed-out";

/** The token of a sign-in that renews itself, asked for before each request.
 * It throws `SignInEnded` once GitHub no longer accepts the sign-in. */
export type TokenSource = () => Promise<string>;

export class GitHubError extends Error {
  readonly code: GitHubFailure;
  /** Whether a write may have taken effect although no answer says so. */
  readonly uncertain: boolean;
  readonly retryAtMs: number | undefined;

  constructor(
    code: GitHubFailure,
    options: { uncertain?: boolean; retryAtMs?: number; cause?: unknown } = {},
  ) {
    super(code, { cause: options.cause });
    this.code = code;
    this.uncertain = options.uncertain ?? false;
    this.retryAtMs = options.retryAtMs;
  }
}

export type GitHubFetch = (url: string, init: RequestInit) => Promise<Response>;
type Json = Readonly<Record<string, unknown>>;

export interface GitHubAccount {
  readonly id: number;
  readonly login: string;
}
export interface GitHubTarget {
  readonly ids: readonly string[];
  readonly repo: string;
  readonly number: number;
  readonly open: boolean;
  readonly assignees: readonly string[];
  readonly labels?: readonly string[];
}
export interface GitHubComment {
  readonly author: string;
  readonly body: string;
  readonly url: string;
  /** When it was last edited, in UTC to the second, the precision GitHub keeps. */
  readonly writtenAt: string;
}
interface Balance {
  readonly limit: number;
  readonly remaining: number;
  readonly resetMs: number;
  readonly readAt: number;
}

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new GitHubError("invalid");
  return value;
}

function utcSecond(value: unknown): string {
  const time = text(value);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(time))
    throw new GitHubError("invalid");
  return time;
}

function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0)
    throw new GitHubError("invalid");
  return Number(value);
}

function repoPath(repo: string): string {
  const parts = repo.split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || /^\.+$/.test(part))
  )
    throw new GitHubError("invalid");
  return `/repos/${parts.join("/")}`;
}

export function isGitHubRepositoryId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,127}$/.test(value);
}

function issuePath(
  repo: string,
  number: number,
  repositoryId?: string,
): string {
  if (repositoryId !== undefined && !isGitHubRepositoryId(repositoryId))
    throw new GitHubError("invalid");
  const path =
    repositoryId === undefined
      ? repoPath(repo)
      : `/repositories/${repositoryId}`;
  return `${path}/issues/${integer(number)}`;
}

function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) throw new GitHubError("invalid");
  return labels.map((label) =>
    text(typeof label === "string" ? label : record(label)?.name),
  );
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  return value !== null && /^\d{1,12}$/.test(value) ? Number(value) : undefined;
}

function limitReset(response: Response): number | undefined {
  const { headers, status } = response;
  const wait = headerNumber(headers, "retry-after");
  if (wait !== undefined) return wallNow() + wait * 1_000;
  const reset = headerNumber(headers, "x-ratelimit-reset");
  if (headerNumber(headers, "x-ratelimit-remaining") === 0 && reset)
    return reset * 1_000;
  return status === 429 ? wallNow() + 60_000 : undefined;
}

/** GitHub's answer as a closed class. A write it did not plainly refuse may have applied. */
function refusal(response: Response, write: boolean): GitHubError {
  const { status } = response;
  if (status === 403 || status === 429) {
    const retryAtMs = limitReset(response);
    if (retryAtMs !== undefined)
      return new GitHubError("rate-limited", { retryAtMs });
  }
  if (status === 401 || status === 403) return new GitHubError("unauthorized");
  if (status === 404 || status === 410) return new GitHubError("not-found");
  if (status === 422) return new GitHubError("rejected");
  return new GitHubError("server-fault", { uncertain: write });
}

function target(value: unknown, repo: string): GitHubTarget {
  const read = record(value);
  const { assignees } = read ?? {};
  // A missing list is not the same as nobody being assigned.
  if (!Array.isArray(assignees)) throw new GitHubError("invalid");
  const ids = [read?.node_id, read?.id].filter(
    (id): id is string | number =>
      typeof id === "string" || typeof id === "number",
  );
  return {
    ids: ids.map(String),
    repo,
    number: integer(read?.number),
    open: read?.state === "open",
    assignees: assignees.map((who) => text(record(who)?.login)),
  };
}

/** One credential's calls. The token leaves only in the header of its own requests. */
export class GitHubDoor {
  #token: string | TokenSource | undefined;
  readonly #fetch: GitHubFetch;
  readonly #signal: AbortSignal;
  #balance: Balance | undefined;
  #heldUntil = 0;
  #requests = 0;

  constructor(
    token: string | TokenSource,
    signal: AbortSignal,
    transport: GitHubFetch = (url, init) => fetch(url, init),
  ) {
    this.#token = signal.aborted ? undefined : token;
    this.#signal = signal;
    // Whoever still holds this door after the session ended holds no credential.
    signal.addEventListener("abort", () => {
      this.#token = undefined;
    });
    this.#fetch = transport;
  }

  /** The token for the next request, renewed first when it is about to end. */
  async #bearer(): Promise<string | undefined> {
    const token = this.#token;
    if (typeof token !== "function") return token;
    try {
      return await token();
    } catch (cause) {
      if (cause instanceof SignInEnded)
        throw new GitHubError("signed-out", { cause });
      throw new GitHubError("unreachable", { cause });
    }
  }

  /** Requests made since the last call of this method. */
  takeCount(): number {
    const count = this.#requests;
    this.#requests = 0;
    return count;
  }

  async #call(
    method: "GET" | "POST",
    path: string,
    body?: Json,
  ): Promise<unknown> {
    if (wallNow() < this.#heldUntil)
      throw new GitHubError("rate-limited", { retryAtMs: this.#heldUntil });
    this.#signal.throwIfAborted();
    const write = method === "POST";
    const signedIn = typeof this.#token === "function";
    const token = await this.#bearer();
    this.#signal.throwIfAborted();
    this.#requests += 1;
    let response: Response;
    try {
      response = await this.#fetch(`${GITHUB_API}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        redirect: "manual",
        signal: AbortSignal.any([
          this.#signal,
          AbortSignal.timeout(DEADLINE_MS),
        ]),
      });
    } catch (cause) {
      throw new GitHubError("unreachable", { uncertain: write, cause });
    }
    this.#observe(response);
    // A sign-in that GitHub took back answers 401, and no other token stands in.
    if (signedIn && response.status === 401)
      throw new GitHubError("signed-out");
    if (!response.ok) throw this.#held(refusal(response, write));
    return this.#json(response, write);
  }

  async #json(response: Response, write: boolean): Promise<unknown> {
    if (response.status === 204) return undefined;
    try {
      return JSON.parse(await boundedBody(response, RESPONSE_BYTES));
    } catch (cause) {
      // The status already says a write applied, but not with which result.
      const unusable =
        cause instanceof ViewerError || cause instanceof SyntaxError;
      throw new GitHubError(unusable ? "invalid" : "unreachable", {
        uncertain: write,
        cause,
      });
    }
  }

  #held(error: GitHubError): GitHubError {
    if (error.retryAtMs !== undefined) this.#heldUntil = error.retryAtMs;
    return error;
  }

  #observe({ headers }: Response): void {
    if (headers.get("x-ratelimit-resource") !== "core") return;
    this.#keepBalance(
      headerNumber(headers, "x-ratelimit-limit"),
      headerNumber(headers, "x-ratelimit-remaining"),
      headerNumber(headers, "x-ratelimit-reset"),
    );
  }

  #keepBalance(limit: unknown, remaining: unknown, reset: unknown): void {
    if (
      typeof limit !== "number" ||
      typeof remaining !== "number" ||
      typeof reset !== "number"
    )
      return;
    this.#balance = {
      limit,
      remaining,
      resetMs: reset * 1_000,
      readAt: performance.now(),
    };
  }

  /**
   * Refuses an act unless this credential's own balance can carry it and
   * `reserve` more requests. `fresh` rereads the balance rather than reusing
   * one read earlier.
   */
  async admit(
    options: { fresh?: boolean; reserve?: number } = {},
  ): Promise<void> {
    const { fresh = false, reserve = 0 } = options;
    let balance = this.#balance;
    if (fresh || !balance || performance.now() - balance.readAt > BALANCE_MS) {
      this.#balance = undefined;
      const answer = record(await this.#call("GET", "/rate_limit"));
      const core = record(record(answer?.resources)?.core);
      this.#keepBalance(core?.limit, core?.remaining, core?.reset);
      balance = this.#balance;
    }
    if (!balance) throw new GitHubError("invalid");
    if (balance.remaining - reserve <= balance.limit * BALANCE_FLOOR)
      throw new GitHubError("rate-limited", { retryAtMs: balance.resetMs });
  }

  async account(): Promise<GitHubAccount> {
    const user = record(await this.#call("GET", "/user"));
    return { id: integer(user?.id), login: text(user?.login) };
  }

  async pull(repo: string, number: number): Promise<GitHubTarget> {
    const value = record(
      await this.#call("GET", `${repoPath(repo)}/pulls/${integer(number)}`),
    );
    const base = record(record(value?.base)?.repo);
    return target(value, text(base?.full_name));
  }

  async issue(
    repo: string,
    number: number,
    repositoryId?: string,
  ): Promise<GitHubTarget> {
    const value = record(
      await this.#call("GET", issuePath(repo, number, repositoryId)),
    );
    if (!value || "pull_request" in value) throw new GitHubError("not-found");
    const prefix = `${GITHUB_API}/repos/`;
    const address = text(value.repository_url);
    if (!address.startsWith(prefix)) throw new GitHubError("invalid");
    return {
      ...target(value, address.slice(prefix.length)),
      ...(repositoryId === undefined
        ? {}
        : { labels: labelNames(value.labels) }),
    };
  }

  async #pages(path: string): Promise<readonly unknown[]> {
    const items: unknown[] = [];
    for (let page = 1; page <= PAGES_MAX; page += 1) {
      const join = path.includes("?") ? "&" : "?";
      const part = await this.#call(
        "GET",
        `${path}${join}per_page=${PAGE_SIZE}&page=${page}`,
      );
      if (!Array.isArray(part)) throw new GitHubError("invalid");
      items.push(...part);
      if (part.length < PAGE_SIZE) return items;
    }
    // A longer list cannot prove that an answer or a dependency is absent.
    throw new GitHubError("invalid");
  }

  /** Comments updated at or after `sinceMs`, oldest first. */
  async comments(
    repo: string,
    number: number,
    sinceMs: number,
  ): Promise<GitHubComment[]> {
    const since = encodeURIComponent(utcText(sinceMs));
    const items = await this.#pages(
      `${repoPath(repo)}/issues/${integer(number)}/comments?since=${since}`,
    );
    return items.map((item) => {
      const comment = record(item);
      return {
        // A deleted account leaves a comment with no author.
        author: String(record(comment?.user)?.login ?? ""),
        body: typeof comment?.body === "string" ? comment.body : "",
        url: commentUrl(comment?.html_url, repo, number),
        writtenAt: utcSecond(comment?.updated_at),
      };
    });
  }

  /** How many issues blocking this one are still open. */
  async openBlockers(
    repo: string,
    number: number,
    repositoryId?: string,
  ): Promise<number> {
    const items = await this.#pages(
      `${issuePath(repo, number, repositoryId)}/dependencies/blocked_by`,
    );
    return items.filter((item) => record(item)?.state !== "closed").length;
  }

  async postComment(
    repo: string,
    number: number,
    body: string,
  ): Promise<string> {
    const path = `${repoPath(repo)}/issues/${integer(number)}/comments`;
    const answer = record(await this.#call("POST", path, { body }));
    const url = typeof answer?.html_url === "string" ? answer.html_url : "";
    const item = url.slice(0, url.lastIndexOf("#")).toLowerCase();
    const base = `https://github.com/${repo.toLowerCase()}`;
    if (
      !/#issuecomment-\d+$/.test(url) ||
      (item !== `${base}/issues/${number}` && item !== `${base}/pull/${number}`)
    )
      throw new GitHubError("invalid", { uncertain: true });
    return url;
  }

  /** Adds one assignee; GitHub ignores a login it cannot assign, so read the reply. */
  async assign(repo: string, number: number, login: string): Promise<void> {
    const path = `${repoPath(repo)}/issues/${integer(number)}/assignees`;
    const answer = await this.#call("POST", path, { assignees: [login] });
    const { assignees } = record(answer) ?? {};
    if (!Array.isArray(assignees))
      throw new GitHubError("invalid", { uncertain: true });
    if (
      !assignees.some((who) =>
        sameLogin(String(record(who)?.login ?? ""), login),
      )
    )
      throw new GitHubError("not-assignable");
  }

  /** Add the configured label without replacing any of an issue's labels. */
  async markForPickup(
    repositoryId: string,
    number: number,
    label: string,
  ): Promise<void> {
    const path = `${issuePath("", number, repositoryId)}/labels`;
    const answer = await this.#call("POST", path, { labels: [label] });
    try {
      if (carriedLabel(labelNames(answer), label) !== undefined) return;
    } catch (error) {
      throw new GitHubError("invalid", { uncertain: true, cause: error });
    }
    throw new GitHubError("invalid", { uncertain: true });
  }
}

export function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * The label `name` as `labels` carries it, compared as GitHub compares label
 * names, without regard to case; `undefined` when it is not there.
 */
export function carriedLabel(
  labels: readonly string[] | undefined,
  name: string,
): string | undefined {
  const wanted = name.toLowerCase();
  return (labels ?? []).find((label) => label.toLowerCase() === wanted);
}

/** Whether `labels` holds any of `names`, without regard to case. */
export function carriesAnyLabel(
  labels: readonly string[] | undefined,
  names: readonly string[],
): boolean {
  return names.some((name) => carriedLabel(labels, name) !== undefined);
}

function commentUrl(value: unknown, repo: string, number: number): string {
  return typeof value === "string" && value.startsWith("https://github.com/")
    ? value
    : `https://github.com/${repo}/issues/${number}`;
}

const reasons: Record<GitHubFailure, string> = {
  unreachable: "GitHub could not be reached.",
  "rate-limited": "GitHub's request limit is too low to send.",
  unauthorized:
    "GitHub refused the token. It may be expired, revoked or missing access.",
  "not-found": "GitHub found no such item for this token.",
  invalid: "GitHub's answer could not be used.",
  rejected: "GitHub refused the request as not valid.",
  "not-assignable":
    "GitHub did not assign that account. Check who receives dispatched work for this token.",
  "server-fault": "GitHub could not complete the request.",
  "signed-out":
    "GitHub no longer accepts your sign-in. Sign in with GitHub again; nothing was written on GitHub.",
};

/** What a failure means, without GitHub's message or the request. */
export function gitHubReason(error: GitHubError): string {
  const reason = reasons[error.code];
  if (error.retryAtMs === undefined) return reason;
  const at = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(error.retryAtMs);
  return `${reason} Try again after ${at}.`;
}
