import type { CliCalls } from "@jig/protocol/bindings/cli";
import type {
  ErrorEnvelope,
  ViewerCapability,
  ViewerHelloReply,
  ViewerTokenIssuedReply,
  ViewerTokenListReply,
} from "@jig/protocol/contract";

export type ViewerFailure = {
  ok: false;
  code: ErrorEnvelope["payload"]["code"];
  reason: string;
  retryMs?: number;
  traceId?: string;
  /** What a request that named nothing could have named, one line for each. */
  choices?: readonly string[];
};

export type ViewerResult<T> = { ok: true; value: T } | ViewerFailure;
export type Awaitable<T> = T | Promise<T>;

export const succeed = <T>(value: T): ViewerResult<T> => ({ ok: true, value });
export const refuse = (
  code: ViewerFailure["code"],
  reason: string,
): ViewerFailure => ({ ok: false, code, reason });

export type ViewerAudience = "cli" | "mcp";
export type FleetScope = ViewerHelloReply["payload"]["fleetScope"];
export type TokenClass = ViewerTokenIssuedReply["payload"]["tokenClass"];

/** The person's forge login, as recorded with the grant: one for every
 * repository, or one for each repository owner (lower case), never both. */
export interface ForgeLogins {
  forgeLogin?: string;
  forgeLogins?: Readonly<Record<string, string>>;
}

/** The owner part of `owner/name`. */
export const repositoryOwner = (repoId: string) =>
  repoId.slice(0, repoId.indexOf("/"));

/** The person's login for a repository. An owner without one has none, whatever
 * the logins for other owners are. */
export function forgeLoginFor(
  { forgeLogin, forgeLogins }: ForgeLogins,
  repoId: string,
): string | undefined {
  if (!forgeLogins) return forgeLogin;
  const owner = repositoryOwner(repoId);
  return Object.hasOwn(forgeLogins, owner) ? forgeLogins[owner] : undefined;
}

/** Current Directory grant. The digest covers scoped membership beyond repository IDs. */
export type WorkIdentities = Readonly<
  NonNullable<ViewerHelloReply["payload"]["workIdentities"]>
>;

export const isWorkIdentities = (value: unknown): value is WorkIdentities => {
  const part = (text: unknown) =>
    typeof text === "string" && /^[A-Za-z0-9._:/-]{1,128}$/.test(text);
  return (
    Array.isArray(value) &&
    value.length <= WORK_ACCOUNTS_MAX &&
    value.every(
      (entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        Object.keys(entry).length === 2 &&
        "source" in entry &&
        "id" in entry &&
        part(entry.source) &&
        part(entry.id),
    ) &&
    new Set(value.map(({ source, id }) => JSON.stringify([source, id])))
      .size === value.length
  );
};

/** The most Work accounts a hello reply names. */
export const WORK_ACCOUNTS_MAX = 32;

/** The accounts Work counts as the person's: those stated, then each forge
 * login of the grant that they do not already name. */
export function workAccountsOf({
  workIdentities = [],
  forgeLogin,
  forgeLogins,
}: ForgeLogins & { readonly workIdentities?: WorkIdentities }) {
  const accounts = [...workIdentities];
  const forge = forgeLogin ? [forgeLogin] : Object.values(forgeLogins ?? {});
  for (const id of new Set(forge))
    if (!accounts.some((one) => one.source === "github.com" && one.id === id))
      accounts.push({ source: "github.com", id });
  return accounts;
}

/** What one source of access gives: the per-person grant, or one mapped group. */
export interface AccessPart {
  readonly repositories: readonly string[];
  readonly capabilities: readonly ViewerCapability[];
  readonly fleetScope: FleetScope;
  readonly visibleHostIds: readonly string[];
  /** The teams that name the group of this part. */
  readonly teamIds?: readonly string[];
  /** The session a group part was verified for. The person's terms have none. */
  readonly sessionHash?: string;
}

/** A part of a grant, with when it ends: the person's own terms at their end
 * date, a group with the session that verified it. */
export interface GrantPart extends AccessPart {
  readonly expiresAtMs: number;
}

export interface LiveViewerGrant extends ForgeLogins {
  /** Set when a mapped group gives something. The lists beside it are then the
   * union of the parts, and `expiresAtMs` the end of the last of them. */
  parts?: readonly GrantPart[];
  workIdentities?: WorkIdentities;
  principalId: string;
  principalKind: "human" | "service";
  grantRevision: number;
  /** The revision since which only the end date has moved. */
  unchangedSince?: number;
  expiresAtMs: number;
  scopeDigest: string;
  repositories: readonly string[];
  capabilities: readonly ViewerCapability[];
  fleetScope: FleetScope;
}

/** What a token has that its person made for an agent they talk to. A token
 * without these terms is a program's, and no topic is open to it. */
export interface AgentTerms {
  readonly createTopics: boolean;
  /** The marks of the topics that the person named for it, never their IDs:
   * this row also names the person, and it stays in the permanent log. */
  readonly topics: readonly string[];
}

export interface ViewerTokenRecord {
  tokenId: string;
  secretHash: string;
  principalId: string;
  tokenClass: TokenClass;
  label: string;
  repositories: readonly string[];
  capabilities: readonly ViewerCapability[];
  createdAtMs: number;
  expiresAtMs: number;
  renewedUntilMs: number;
  grantRevision: number;
  /** The browser session that made the token, or the first one it replaces.
   * The token has that session's group part for as long as it is open. */
  sessionHash?: string;
  revokedAtMs: number | null;
  /** Set only by the person's own session, and kept by a refresh. */
  forAgent?: AgentTerms;
  clientCorrelationId?: string;
  predecessorId?: string;
  rotation?: {
    successorId: string;
    grantRevision: number;
    graceEndsAtMs: number;
  };
}

/**
 * Authoritative Directory transaction. Check cancellation before starting the
 * recovery append. Once admission is durable, finish the local commit.
 */
/** What an admitted request stood on: one grant revision, and the stored
 * browser session or token that vouched for it, if one did. */
export interface ViewerProof {
  readonly grantRevision: number;
  readonly sessionHash?: string;
  readonly tokenHash?: string;
}

/** Whose group part a directory transaction reads: that of the session itself,
 * or of the one that made the token. */
export type ViewerStanding = Pick<ViewerProof, "sessionHash" | "tokenHash">;

export interface ViewerTokenTransaction {
  grant: LiveViewerGrant;
  /** The grant a token stands on, with the group part of its own session. */
  grantOf(token: ViewerTokenRecord): LiveViewerGrant | undefined;
  token(tokenId: string): ViewerTokenRecord | undefined;
  /** The mark of a topic that this person may use now, for the token that keeps
   * it. One that does not exist and one that is closed to them are the same
   * answer, undefined, of the same single read. */
  markOfTopic(topicId: string, tokenId: string): Awaitable<string | undefined>;
  activeCount(nowMs: number): number;
  listAfter(after: string, limit: number): readonly ViewerTokenRecord[];
  spent(operation: "issue" | "refresh", key: string): boolean;
  /** The decision that stores a change refuses when its proof has ended. */
  issue(
    record: ViewerTokenRecord,
    key: string,
    signal: AbortSignal,
    proof?: ViewerProof,
  ): Awaitable<ViewerResult<undefined>>;
  rotate(
    prior: ViewerTokenRecord,
    successor: ViewerTokenRecord,
    key: string,
    signal: AbortSignal,
    proof?: ViewerProof,
  ): Awaitable<ViewerResult<undefined>>;
  /** End a token, and at once the grace of every token it replaced. */
  revoke(
    tokenId: string,
    revokedAtMs: number,
    signal: AbortSignal,
    proof?: ViewerProof,
  ): Awaitable<ViewerResult<undefined>>;
}

export interface ViewerTokenDirectory {
  /** One consistent directory read, indexed by hash and restricted to viewer credentials. */
  find(
    hash: string,
    signal: AbortSignal,
  ): Awaitable<
    ViewerResult<{
      token: ViewerTokenRecord;
      grant: LiveViewerGrant;
      visibleHostIds: readonly string[];
    }>
  >;
  read<T>(
    principalId: string,
    signal: AbortSignal,
    read: (transaction: ViewerTokenTransaction) => Awaitable<ViewerResult<T>>,
    standing?: ViewerStanding,
  ): Promise<ViewerResult<T>>;
  /** Subscribe before rechecking authorization so a held poll cannot miss a withdrawal. */
  subscribe(
    principalId: string,
    tokenId: string,
    changed: () => void,
  ): () => void;
  write<T>(
    principalId: string,
    signal: AbortSignal,
    decide: (transaction: ViewerTokenTransaction) => Awaitable<ViewerResult<T>>,
    standing?: ViewerStanding,
  ): Promise<ViewerResult<T>>;
}

/** The logins are the forge attribution of a browser session, from its current
 * grant. */
export interface ViewerAccess extends ForgeLogins {
  workIdentities?: WorkIdentities;
  instanceId: string;
  principalId: string;
  principalKind: "human" | "service";
  audience: ViewerAudience | "browser";
  grantRevision: number;
  grantExpiresAtMs: number;
  scopeDigest: string;
  repositories: readonly string[];
  capabilities: readonly ViewerCapability[];
  fleetScope: FleetScope;
  teamIds: readonly string[];
  visibleHostIds: readonly string[];
  /** Set when a mapped group gives something: what each source of access gives.
   * The lists above are then only their union. Ask `access.ts` for a pair. */
  parts?: readonly (AccessPart & Pick<GrantPart, "sessionHash">)[];
  /** The stored browser session that vouches for this access, if one does. */
  sessionHash?: string;
}

export interface BearerViewerAccess extends ViewerAccess {
  audience: ViewerAudience;
  tokenId: string;
  tokenHash: string;
  /** Whether the token's person made it for an agent they talk to. */
  forAgent: boolean;
}

/** A viewer as the listener verified it, from a front, a session or a token. */
export interface ViewerSession {
  readonly access: ViewerAccess | BearerViewerAccess;
  /** When this person last proved who they are. */
  readonly authenticatedAtMs: number;
  readonly csrfToken?: string;
}

export interface ViewerReadContext {
  access: ViewerAccess;
  /** Cancels held polls on access changes, disconnects, and the request deadline. */
  signal: AbortSignal;
}

export type ViewerReadRoute =
  | "health.check"
  | "viewer.snapshot"
  | "viewer.changes"
  | "work.list"
  | "work.show"
  | "receipt.get"
  | "thread.get"
  | "host.capacity";

type FramePayload<T> = T extends { payload: infer P } ? P : undefined;
type Projected<N extends ViewerReadRoute> = Omit<
  FramePayload<Exclude<CliCalls[N]["reply"], ErrorEnvelope>>,
  "scopeDigest" | "serverTimeMs" | "grantRevision" | "grantExpiresAtMs"
>;

/**
 * The live state reader applies repository and fleet visibility before filtering,
 * joining, counting or issuing a cursor. Each cursor authenticates the instance,
 * audience, operation, principal, grant, scope, query and its position.
 */
export type ViewerProjection = {
  [N in ViewerReadRoute]: (
    payload: FramePayload<CliCalls[N]["request"]>,
    context: ViewerReadContext,
  ) => Awaitable<ViewerResult<Projected<N>>>;
};

export type ViewerTokenMetadata =
  ViewerTokenListReply["payload"]["items"][number];
