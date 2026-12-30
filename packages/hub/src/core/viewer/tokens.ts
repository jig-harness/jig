import type {
  ViewerTokenIssuedReply,
  ViewerTokenIssueRequest,
  ViewerTokenListReply,
  ViewerTokenListRequest,
  ViewerTokenRefreshRequest,
  ViewerTokenRevokeRequest,
  ViewerTokenRevokedReply,
} from "@jig/protocol/contract";
import { holdsOn } from "./access.ts";
import { hex, intersect, sha256, tokenProblem } from "./authority.ts";
import { uniqueSorted } from "./sorted.ts";
import {
  refuse,
  succeed,
  type AgentTerms,
  type BearerViewerAccess,
  type LiveViewerGrant,
  type ViewerProof,
  type ViewerResult,
  type ViewerTokenDirectory,
  type ViewerTokenMetadata,
  type ViewerTokenRecord,
  type ViewerTokenTransaction,
} from "./ports.ts";
import { isWholeRight, tokenMayHold } from "./token-rights.ts";
import { makeTokenPageCursor, readTokenPageCursor } from "./token-page.ts";

const DAY = 86_400_000;
const SIGN_IN_WINDOW = 7 * DAY;
const ROTATION_GRACE = 60_000;
const MAX_ACTIVE = 20;

/** Issued only by the browser listener after session, Origin and CSRF checks. */
export interface TokenSession extends ViewerProof {
  principalId: string;
  authenticatedAtMs: number;
}

/** A person's own session, or the server's administrator for that viewer. */
export type TokenIssuer =
  | { session: TokenSession }
  | { administratorFor: string };

export type TokenActor = TokenIssuer | { bearer: BearerViewerAccess };

const grantChanged = () =>
  refuse(
    "grant-changed",
    "The viewer grant changed while serving the request.",
  );

function currentActor(
  actor: TokenActor,
  transaction: ViewerTokenTransaction,
  now: number,
): ViewerResult<ViewerTokenRecord | undefined> {
  const { grant } = transaction;
  if (grant.expiresAtMs <= now)
    return refuse("grant-stale", "The viewer grant is no longer current.");
  if ("administratorFor" in actor) return succeed(undefined);
  if ("session" in actor) {
    if (
      actor.session.principalId !== grant.principalId ||
      grant.principalKind !== "human" ||
      actor.session.authenticatedAtMs > now ||
      actor.session.authenticatedAtMs + SIGN_IN_WINDOW <= now
    )
      return refuse(
        "unauthorized",
        "A current human viewer session is required.",
      );
    return actor.session.grantRevision === grant.grantRevision
      ? succeed(undefined)
      : grantChanged();
  }
  const { bearer } = actor;
  const token = transaction.token(bearer.tokenId);
  if (token === undefined || token.secretHash !== bearer.tokenHash)
    return refuse(
      "token-revoked",
      "The viewer token has expired or been revoked.",
    );
  const invalid = tokenProblem(token, grant, now);
  if (invalid !== undefined) return invalid;
  return bearer.grantRevision === grant.grantRevision
    ? succeed(token)
    : grantChanged();
}

function writeActor(
  actor: TokenActor,
  transaction: ViewerTokenTransaction,
  now: number,
  signal: AbortSignal,
): ViewerResult<ViewerTokenRecord | undefined> {
  return signal.aborted
    ? refuse("deadline-passed", "The token request expired before admission.")
    : currentActor(actor, transaction, now);
}

function proofOf(actor: TokenActor): ViewerProof | undefined {
  if ("administratorFor" in actor) return undefined;
  return "session" in actor ? actor.session : actor.bearer;
}

/** Which of these repositories the grant gives with every asked capability.
 * Without a choice, a token gets those and no other. */
function repositoriesFor(
  grant: LiveViewerGrant,
  asked: readonly string[] | undefined,
  capabilities: LiveViewerGrant["capabilities"],
): string[] | undefined {
  if (!capabilities.every((one) => grant.capabilities.includes(one)))
    return undefined;
  if (!grant.parts) {
    const repos = uniqueSorted(asked ?? grant.repositories);
    return repos.every((repo) => grant.repositories.includes(repo))
      ? repos
      : undefined;
  }
  const given = (repo: string) =>
    capabilities.every((capability) => holdsOn(grant, capability, repo));
  const repos = uniqueSorted(asked ?? grant.repositories.filter(given));
  return repos.length && repos.every(given) ? repos : undefined;
}

function ownerOf(actor: TokenActor): string {
  if ("administratorFor" in actor) return actor.administratorFor;
  return "session" in actor
    ? actor.session.principalId
    : actor.bearer.principalId;
}

function tokenMetadata(record: ViewerTokenRecord): ViewerTokenMetadata {
  return {
    tokenId: record.tokenId,
    tokenClass: record.tokenClass,
    capabilities: [...record.capabilities],
    repositories: [...record.repositories],
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
    revokedAtMs: record.revokedAtMs,
    ...(record.clientCorrelationId === undefined
      ? {}
      : { clientCorrelationId: record.clientCorrelationId }),
    forAgent: shownTerms(record),
  };
}

/** What a list tells of a token's terms. None is a program's. */
export const shownTerms = ({
  forAgent,
}: Pick<ViewerTokenRecord, "forAgent">) =>
  forAgent
    ? {
        createTopics: forAgent.createTopics,
        namedTopics: forAgent.topics.length,
      }
    : null;

/** The terms of a token that a person makes for an agent. Only their own
 * session gives any, and only for topics that they may use themselves. Behind a
 * trusted front that session has no hash, so ask who issues, never the hash. */
async function agentTermsFor(
  issuer: TokenIssuer,
  { forAgent, tokenClass }: ViewerTokenIssueRequest["payload"],
  transaction: ViewerTokenTransaction,
  tokenId: string,
): Promise<ViewerResult<{ readonly forAgent?: AgentTerms }>> {
  if (!forAgent) return succeed({});
  if (
    !("session" in issuer) ||
    transaction.grant.principalKind !== "human" ||
    tokenClass === "service-read"
  )
    return refuse(
      "outside-scope",
      "Only a person's own signed-in session makes a token for an agent.",
    );
  const topics = uniqueSorted(forAgent.topics ?? []);
  // Every name is looked up, so the time says nothing about which one failed.
  const marks = await Promise.all(
    topics.map((topicId) => transaction.markOfTopic(topicId, tokenId)),
  );
  const open = marks.filter((mark) => mark !== undefined);
  return open.length === topics.length
    ? succeed({
        forAgent: {
          createTopics: forAgent.createTopics,
          topics: uniqueSorted(open),
        },
      })
    : refuse("not-found", "One of the named topics is not there for you.");
}

const newTokenId = () => crypto.randomUUID().replaceAll("-", "");

async function newToken(
  identity: Omit<ViewerTokenRecord, "secretHash" | "revokedAtMs">,
) {
  const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
  const record: ViewerTokenRecord = {
    ...identity,
    secretHash: await sha256(secret),
    revokedAtMs: null,
  };
  return { secret, record };
}

function issued(
  secret: string,
  record: ViewerTokenRecord,
  now: number,
): ViewerTokenIssuedReply["payload"] {
  const {
    createdAtMs: _created,
    revokedAtMs: _revoked,
    ...metadata
  } = tokenMetadata(record);
  return {
    ...metadata,
    token: secret,
    grantRevision: record.grantRevision,
    serverTimeMs: now,
  };
}

/** What a token's replacement may hold. It stands on the session that made the
 * first one, so another session's groups never carry it on. */
function standingOf(
  transaction: ViewerTokenTransaction,
  prior: ViewerTokenRecord,
): ViewerResult<{
  readonly held: LiveViewerGrant;
  readonly capabilities: LiveViewerGrant["capabilities"];
}> {
  const held = transaction.grantOf(prior);
  // The token may be from before it was decided what no token holds.
  const capabilities = held
    ? intersect(prior.capabilities, held.capabilities).filter((one) =>
        tokenMayHold(held.principalKind, one),
      )
    : [];
  return held && capabilities.length
    ? succeed({ held, capabilities })
    : refuse(
        "outside-scope",
        "The viewer grant leaves this token no capability.",
      );
}

export function createViewerTokens(
  instanceId: string,
  directory: ViewerTokenDirectory,
  cursorKey: CryptoKey,
  nowMs: () => number,
) {
  return {
    issue(
      issuer: TokenIssuer,
      payload: ViewerTokenIssueRequest["payload"],
      signal: AbortSignal,
    ): Promise<ViewerResult<ViewerTokenIssuedReply["payload"]>> {
      return directory.write(
        ownerOf(issuer),
        signal,
        async (transaction) => {
          const now = nowMs();
          const actor = writeActor(issuer, transaction, now, signal);
          if (!actor.ok) return actor;
          const { grant } = transaction;
          const capabilities = uniqueSorted(payload.capabilities);
          const repos = repositoriesFor(
            grant,
            payload.repositories,
            capabilities,
          );
          if (
            (payload.tokenClass === "service-read") !==
              (grant.principalKind === "service") ||
            capabilities.length === 0 ||
            !capabilities.every((one) =>
              tokenMayHold(grant.principalKind, one),
            ) ||
            !isWholeRight(capabilities) ||
            repos === undefined
          )
            return refuse(
              "outside-scope",
              "The requested viewer token scope exceeds the viewer grant.",
            );
          if (payload.ttlMs < 1 || payload.ttlMs > DAY)
            return refuse(
              "invalid-request",
              "The token lifetime must be positive and at most 24 hours.",
            );
          const tokenId = newTokenId();
          const terms = await agentTermsFor(
            issuer,
            payload,
            transaction,
            tokenId,
          );
          if (!terms.ok) return terms;
          if (transaction.spent("issue", payload.idempotencyKey))
            return refuse(
              "key-reused",
              "This issue key is spent. List tokens to check the outcome.",
            );
          if (transaction.activeCount(now) >= MAX_ACTIVE)
            return refuse(
              "rate-limited",
              "This viewer already holds the maximum number of active tokens.",
            );
          const renewedUntilMs =
            ("session" in issuer ? issuer.session.authenticatedAtMs : now) +
            SIGN_IN_WINDOW;
          const { secret, record } = await newToken({
            tokenId,
            tokenClass: payload.tokenClass,
            label: payload.label,
            principalId: ownerOf(issuer),
            repositories: repos,
            capabilities,
            createdAtMs: now,
            renewedUntilMs,
            expiresAtMs: Math.min(
              now + payload.ttlMs,
              grant.expiresAtMs,
              renewedUntilMs,
            ),
            grantRevision: grant.grantRevision,
            ...("session" in issuer && issuer.session.sessionHash
              ? { sessionHash: issuer.session.sessionHash }
              : {}),
            ...terms.value,
            ...(payload.clientCorrelationId === undefined
              ? {}
              : { clientCorrelationId: payload.clientCorrelationId }),
          });
          const admittedAt = nowMs();
          const current = writeActor(issuer, transaction, admittedAt, signal);
          if (!current.ok) return current;
          if (record.expiresAtMs <= admittedAt)
            return refuse("grant-stale", "The token expired before admission.");
          const commit = await transaction.issue(
            record,
            payload.idempotencyKey,
            signal,
            proofOf(issuer),
          );
          return commit.ok ? succeed(issued(secret, record, now)) : commit;
        },
        proofOf(issuer),
      );
    },

    refresh(
      session: TokenSession,
      payload: ViewerTokenRefreshRequest["payload"],
      signal: AbortSignal,
    ): Promise<ViewerResult<ViewerTokenIssuedReply["payload"]>> {
      return directory.write(
        session.principalId,
        signal,
        async (transaction) => {
          const now = nowMs();
          const actor = writeActor({ session }, transaction, now, signal);
          if (!actor.ok) return actor;
          if (transaction.spent("refresh", payload.idempotencyKey))
            return refuse(
              "key-reused",
              "This refresh key is spent. List tokens to check the outcome.",
            );
          const { grant } = transaction;
          const prior = transaction.token(payload.tokenId);
          if (
            prior === undefined ||
            prior.tokenClass === "service-read" ||
            prior.principalId !== session.principalId
          )
            return refuse("not-found", "No such viewer token.");
          const invalid = tokenProblem(prior, grant, now);
          if (invalid !== undefined) return invalid;
          if (prior.rotation !== undefined)
            return refuse(
              "key-reused",
              "This token already has a replacement.",
            );
          if (transaction.activeCount(now) >= MAX_ACTIVE)
            return refuse(
              "rate-limited",
              "This viewer already holds the maximum number of active tokens.",
            );
          const standing = standingOf(transaction, prior);
          if (!standing.ok) return standing;
          const { held, capabilities } = standing.value;
          const renewedUntilMs = Math.max(
            prior.renewedUntilMs,
            session.authenticatedAtMs + SIGN_IN_WINDOW,
          );
          const expiresAtMs = Math.min(
            now + DAY,
            held.expiresAtMs,
            renewedUntilMs,
          );
          if (expiresAtMs <= now)
            return refuse(
              "grant-stale",
              "A fresh human sign-in is required to rotate the token.",
            );
          const { secret, record } = await newToken({
            tokenId: newTokenId(),
            tokenClass: prior.tokenClass,
            label: prior.label,
            principalId: session.principalId,
            predecessorId: prior.tokenId,
            repositories: intersect(prior.repositories, held.repositories),
            capabilities,
            createdAtMs: now,
            expiresAtMs,
            renewedUntilMs,
            grantRevision: grant.grantRevision,
            ...(prior.sessionHash ? { sessionHash: prior.sessionHash } : {}),
            ...(prior.forAgent ? { forAgent: prior.forAgent } : {}),
            ...(payload.clientCorrelationId === undefined
              ? {}
              : { clientCorrelationId: payload.clientCorrelationId }),
          });
          const admittedAt = nowMs();
          const current = writeActor(
            { session },
            transaction,
            admittedAt,
            signal,
          );
          if (!current.ok) return current;
          const refreshProblem = tokenProblem(prior, grant, admittedAt);
          if (refreshProblem !== undefined) return refreshProblem;
          const graceEndsAtMs = Math.min(
            admittedAt + ROTATION_GRACE,
            prior.expiresAtMs,
          );
          const commit = await transaction.rotate(
            {
              ...prior,
              rotation: {
                successorId: record.tokenId,
                grantRevision: grant.grantRevision,
                graceEndsAtMs,
              },
            },
            record,
            payload.idempotencyKey,
            signal,
            session,
          );
          return commit.ok ? succeed(issued(secret, record, now)) : commit;
        },
        session,
      );
    },

    revoke(
      actor: TokenActor,
      payload: ViewerTokenRevokeRequest["payload"],
      signal: AbortSignal,
    ): Promise<ViewerResult<ViewerTokenRevokedReply["payload"]>> {
      return directory.write<ViewerTokenRevokedReply["payload"]>(
        ownerOf(actor),
        signal,
        async (transaction) => {
          const now = nowMs();
          const current = writeActor(actor, transaction, now, signal);
          if (!current.ok) return current;
          const token = transaction.token(payload.tokenId);
          const bearer = current.value;
          if (
            token === undefined ||
            token.principalId !== ownerOf(actor) ||
            (bearer !== undefined &&
              bearer.tokenId !== token.tokenId &&
              bearer.rotation?.successorId !== token.tokenId)
          )
            return refuse("not-found", "No such viewer token.");
          if (token.revokedAtMs !== null)
            return succeed({
              tokenId: token.tokenId,
              revokedAtMs: token.revokedAtMs,
              alreadyRevoked: true,
            });
          const commit = await transaction.revoke(
            token.tokenId,
            now,
            signal,
            proofOf(actor),
          );
          return commit.ok
            ? succeed({
                tokenId: token.tokenId,
                revokedAtMs: now,
                alreadyRevoked: false,
              })
            : commit;
        },
        proofOf(actor),
      );
    },

    list(
      actor: TokenActor,
      payload: ViewerTokenListRequest["payload"],
      signal: AbortSignal,
    ): Promise<ViewerResult<ViewerTokenListReply["payload"]>> {
      return directory.read(
        ownerOf(actor),
        signal,
        async (transaction) => {
          const now = nowMs();
          const current = currentActor(actor, transaction, now);
          if (!current.ok) return current;
          const { grantRevision, scopeDigest } = transaction.grant;
          const bearer = current.value;
          const scope = [
            instanceId,
            ownerOf(actor),
            bearer?.tokenId ?? null,
            grantRevision,
            scopeDigest,
          ];
          const after =
            payload.pageCursor === undefined
              ? ""
              : await readTokenPageCursor(cursorKey, scope, payload.pageCursor);
          if (after === undefined)
            return refuse(
              "cursor-invalid",
              "The token page cursor does not match the current grant.",
            );
          const limit = payload.limit ?? 50;
          const listed =
            bearer === undefined
              ? transaction.listAfter(after, limit + 1)
              : [
                  bearer,
                  bearer.rotation
                    ? transaction.token(bearer.rotation.successorId)
                    : undefined,
                ]
                  .filter(
                    (record): record is ViewerTokenRecord =>
                      record !== undefined && record.tokenId > after,
                  )
                  .sort((a, b) => (a.tokenId < b.tokenId ? -1 : 1));
          const items = listed.slice(0, limit).map(tokenMetadata);
          const last = items.at(-1);
          const nextCursor =
            listed.length > limit && last !== undefined
              ? await makeTokenPageCursor(cursorKey, scope, last.tokenId)
              : null;
          return succeed({
            items,
            serverTimeMs: now,
            page: {
              limit,
              nextCursor,
              hasMore: nextCursor !== null,
              watermarkRevision: grantRevision,
              totalEstimate: null,
            },
          });
        },
        proofOf(actor),
      );
    },
  };
}

export type ViewerTokens = ReturnType<typeof createViewerTokens>;
