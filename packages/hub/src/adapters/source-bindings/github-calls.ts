// Scope: how the GitHub registry adapter sends. The requests of one port
// operation share one deadline, go through the governed transport the
// adapter is given (ADR-0021), and fail as the port's errors by the class
// the transport reports, never by the text of an answer. What GitHub says
// of the repository is used only when that repository is the registry the
// configuration names.
import {
  type CallBounds,
  RegistryDeniedError,
  RegistryOperationError,
  TransientRegistryError,
} from "../../core/source-bindings/git-ref-store.ts";
import { isOid } from "../../core/source-bindings/reader.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";
import type { ConfiguredRegistry } from "./registry-configuration.ts";

/** What every request carries: its cancellation, its deadline, and the repository the cost ledger names. */
interface Bounds {
  signal: AbortSignal;
  /** When the request's time is up, epoch milliseconds. */
  deadlineAt: number;
  repository?: string | null;
}

/** Why a request failed: the transport's closed class, and words for a person. */
export interface CallFailure {
  code: string;
  reason: string;
  /** The error the failure stands for, where there was one. */
  cause?: unknown;
}

type Called<T> = { ok: true; value: T } | { ok: false; failure: CallFailure };

/**
 * The calls the adapter makes, as the repository's governed GitHub transport
 * (`githubFetchTransport`, `plugin/shared/outbound/github-fetch.ts`) answers
 * them: a package imports nothing outside `packages/`, so whoever builds the
 * adapter gives it that transport.
 */
export interface GitHubApi {
  /** The answer's `data`; an answer with any GraphQL error is a failure. A mutation is never sent twice. */
  graphql(
    request: Bounds & { query: string; variables: Fields },
  ): Promise<Called<unknown>>;
  rest(
    request: Bounds & { method?: string; path: string; body?: Fields },
  ): Promise<Called<{ body: string }>>;
  /** Every item of a paged list, or a failure, never a part of the list. */
  pages(request: Bounds & { path: string }): Promise<Called<unknown[]>>;
}

/** What the adapter sends through, the registry it may reach, and how long one port operation may take. */
export interface GitHubConnection {
  api: GitHubApi;
  registry: ConfiguredRegistry;
  /** The clock the transport's deadlines are on. */
  nowMs: () => number;
  timeoutMs: number;
}

type PortError = new (message: string, options?: ErrorOptions) => Error;

/** The port's error for each class of failure. A class that is not here is one no retry within the deadline can help. */
const ERROR_OF = new Map<string, PortError>([
  // GitHub answers for what a credential may not see as if it did not exist.
  ["unauthorized", RegistryDeniedError],
  ["not-found", RegistryDeniedError],
  ["unreachable", TransientRegistryError],
  ["server-fault", TransientRegistryError],
  ["too-costly", TransientRegistryError],
  ["local-contention", TransientRegistryError],
]);

/** The port's error for a failed call, named by `what` was being done. */
export function registryError(failure: CallFailure, what: string): Error {
  const PortError = ERROR_OF.get(failure.code) ?? RegistryOperationError;
  return new PortError(`${what}: ${failure.reason}`, { cause: failure });
}

/** A REST answer's JSON object. */
function parsed(body: string, what: string): Fields {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    throw new RegistryOperationError(`${what}: the answer is not JSON`, {
      cause: error,
    });
  }
  const fields = fieldsOf(value);
  if (fields === null)
    throw new RegistryOperationError(`${what}: the answer is not an object`);
  return fields;
}

/** Why `repository` is not the configured registry, by the stable IDs names cannot change, or null when it is. */
function identityProblem(
  repository: Fields,
  { location, repositoryId }: ConfiguredRegistry,
): string | null {
  const is = (value: unknown, id: string) =>
    typeof value === "number" && String(value) === id;
  if (!is(repository.databaseId, repositoryId))
    return `it is repository ${String(repository.databaseId)}, not ${repositoryId}`;
  const ownerId = fieldsOf(repository.owner)?.databaseId;
  return is(ownerId, location.ownerId)
    ? null
    : `its owner is ${String(ownerId)}, not ${location.ownerId}`;
}

/** The requests of one port operation. */
export class RegistryCalls {
  readonly #api: GitHubApi;
  readonly #registry: ConfiguredRegistry;
  readonly #bounds: Bounds;
  readonly #name: string;
  readonly #nowMs: () => number;

  constructor(
    { api, registry, nowMs, timeoutMs }: GitHubConnection,
    bounds?: CallBounds,
  ) {
    const { owner, repository } = registry.location;
    const limit = Math.min(
      timeoutMs,
      Math.max(1, bounds?.timeoutMs ?? timeoutMs),
    );
    this.#api = api;
    this.#registry = registry;
    this.#name = `${owner}/${repository}`;
    this.#nowMs = nowMs;
    this.#bounds = {
      signal: bounds?.signal ?? new AbortController().signal,
      deadlineAt: nowMs() + limit,
      repository: this.#name.toLowerCase(),
    };
  }

  /** Whether the call's stop ended or its time is up, so nothing more should be sent in it. */
  get expired(): boolean {
    return (
      this.#bounds.signal.aborted || this.#nowMs() >= this.#bounds.deadlineAt
    );
  }

  /** What `query` selects of the repository, which is the configured registry. */
  async repository(query: string, variables: Fields = {}): Promise<Fields> {
    const { owner, repository: name } = this.#registry.location;
    const what = `reading ${this.#name}`;
    const called = await this.#api.graphql({
      ...this.#bounds,
      query,
      variables: { owner, name, ...variables },
    });
    if (!called.ok) throw registryError(called.failure, what);
    const repository = fieldsOf(fieldsOf(called.value)?.repository);
    if (repository === null)
      throw new RegistryDeniedError(`${what}: GitHub showed no repository`);
    const problem = identityProblem(repository, this.#registry);
    if (problem !== null)
      throw new RegistryOperationError(
        `${this.#name} is not the configured registry: ${problem}`,
      );
    return repository;
  }

  /** Every item of one of the repository's lists. */
  async list(route: string): Promise<unknown[]> {
    const called = await this.#api.pages({
      ...this.#bounds,
      path: this.#path(route),
    });
    if (!called.ok) throw registryError(called.failure, `reading ${route}`);
    return called.value;
  }

  /** One of the repository's objects. */
  async read(route: string): Promise<Fields> {
    return this.#rest(this.#path(route), route);
  }

  /**
   * The repository's transfer history, asked by its stable ID: GitHub names
   * a transfer to another namespace, or none when the repository never moved.
   */
  async transfers(repositoryId: string): Promise<unknown[]> {
    const repoRoute = `repositories/${encodeURIComponent(repositoryId)}`;
    const repository = await this.#rest(repoRoute, repoRoute);
    if (String(repository.id) !== repositoryId)
      throw new RegistryOperationError(
        `repository ${repositoryId} is not the repository GitHub named: it is ${String(repository.id)}`,
      );
    const fullName = repository.full_name;
    const [owner, name] =
      typeof fullName === "string" ? fullName.split("/") : [];
    if (
      typeof owner !== "string" ||
      typeof name !== "string" ||
      !owner ||
      !name
    )
      throw new RegistryOperationError(
        `repository ${repositoryId} has no GitHub full name to ask for its transfers`,
      );
    const route = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/transfers`;
    const called = await this.#api.rest({ ...this.#bounds, path: route });
    if (!called.ok) throw registryError(called.failure, `reading ${route}`);
    let value: unknown;
    try {
      value = JSON.parse(called.value.body);
    } catch (error) {
      throw new RegistryOperationError(
        `reading ${route}: the answer is not JSON`,
        { cause: error },
      );
    }
    if (!Array.isArray(value))
      throw new RegistryOperationError(
        `reading ${route}: the answer is not a list`,
      );
    return value;
  }

  async #rest(path: string, what: string): Promise<Fields> {
    const called = await this.#api.rest({ ...this.#bounds, path });
    if (!called.ok) throw registryError(called.failure, `reading ${what}`);
    return parsed(called.value.body, `reading ${what}`);
  }

  /** Creates one Git object, which no branch holds yet, and returns its OID. */
  async create(kind: "tree" | "commit", body: Fields): Promise<string> {
    const what = `writing a ${kind}`;
    const called = await this.#api.rest({
      ...this.#bounds,
      method: "POST",
      path: this.#path(`git/${kind}s`),
      body,
    });
    if (!called.ok) throw registryError(called.failure, what);
    const { sha } = parsed(called.value.body, what);
    if (!isOid(sha))
      throw new RegistryOperationError(`${what}: the answer names no object`);
    return sha;
  }

  /** Sends the mutation `name`: null when GitHub's answer shows that it ran, or why it failed. */
  async mutate(
    name: string,
    query: string,
    input: Fields,
  ): Promise<CallFailure | null> {
    const called = await this.#api.graphql({
      ...this.#bounds,
      query,
      variables: { input },
    });
    if (!called.ok) return called.failure;
    return fieldsOf(fieldsOf(called.value)?.[name]) === null
      ? { code: "invalid", reason: `the answer does not show that ${name} ran` }
      : null;
  }

  #path(route: string): string {
    const { owner, repository } = this.#registry.location;
    return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/${route}`;
  }
}
