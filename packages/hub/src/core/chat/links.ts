// Scope: the record linking a verified Slack user in a pinned workspace to a
// forge login and Hub principal (`chat-link`). Rights and repository grants
// stay outside this record and are resolved live through the actor directory
// port (A6).
import { type Outcome, failed, ok } from "../outcome.ts";
import type { Awaitable } from "../viewer/ports.ts";

/** Bounded non-empty identifier without whitespace or control characters. */
const CHAT_ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const FORGE_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;

/** Retention classification for durable `chat-link` records in the directory partition. */
export const CHAT_LINK_RETENTION = {
  classification: "directory-identity-authority",
  containsPersonalData: true,
  fields: [
    "workspaceId",
    "enterpriseId",
    "chatUserId",
    "forgeLogin",
    "principalId",
  ],
  retentionPolicy: "until-erasure",
} as const;

export interface ChatLinkKey {
  readonly workspaceId: string;
  readonly enterpriseId: string | null;
  readonly chatUserId: string;
}

export interface ChatIdentityLink extends ChatLinkKey {
  readonly forgeLogin: string;
  readonly principalId: string;
  readonly linkedAtMs: number;
  readonly revokedAtMs: number | null;
}

export interface UpsertChatLinkInput extends ChatLinkKey {
  readonly forgeLogin: string;
  readonly principalId: string;
  readonly linkedAtMs: number;
}

export interface RevokeChatLinkInput extends ChatLinkKey {
  readonly revokedAtMs: number;
}

export type ChatLinkErrorCode = "invalid-link" | "store-unavailable";

export interface ChatLinkStore {
  findLink(
    key: ChatLinkKey,
    signal: AbortSignal,
  ): Awaitable<Outcome<ChatIdentityLink | undefined, ChatLinkErrorCode>>;
  upsertLink(
    input: UpsertChatLinkInput,
    signal: AbortSignal,
  ): Awaitable<Outcome<ChatIdentityLink, ChatLinkErrorCode>>;
  revokeLink(
    input: RevokeChatLinkInput,
    signal: AbortSignal,
  ): Awaitable<Outcome<boolean, ChatLinkErrorCode>>;
  /** Execute erasure of one chat link across durable storage and recovery state. */
  eraseLink(
    key: ChatLinkKey,
    signal: AbortSignal,
  ): Awaitable<Outcome<boolean, ChatLinkErrorCode>>;
  /** Execute erasure of every chat link bound to `principalId`. */
  erasePrincipal(
    principalId: string,
    signal: AbortSignal,
  ): Awaitable<Outcome<number, ChatLinkErrorCode>>;
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" && value.isWellFormed() && CHAT_ID.test(value)
  );
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function validateChatLinkKey(
  key: ChatLinkKey,
): Outcome<ChatLinkKey, "invalid-link"> {
  if (!validId(key.workspaceId) || !validId(key.chatUserId))
    return failed("invalid-link");
  if (key.enterpriseId !== null && !validId(key.enterpriseId))
    return failed("invalid-link");
  return ok({
    workspaceId: key.workspaceId,
    enterpriseId: key.enterpriseId,
    chatUserId: key.chatUserId,
  });
}

export function validateUpsertChatLink(
  input: UpsertChatLinkInput,
): Outcome<ChatIdentityLink, "invalid-link"> {
  const key = validateChatLinkKey(input);
  if (!key.ok) return key;
  if (
    typeof input.forgeLogin !== "string" ||
    !input.forgeLogin.isWellFormed() ||
    !FORGE_LOGIN.test(input.forgeLogin)
  )
    return failed("invalid-link");
  if (!validId(input.principalId)) return failed("invalid-link");
  if (!validTimestamp(input.linkedAtMs)) return failed("invalid-link");
  return ok({
    ...key.value,
    forgeLogin: input.forgeLogin,
    principalId: input.principalId,
    linkedAtMs: input.linkedAtMs,
    revokedAtMs: null,
  });
}

export function validateChatLinkPrincipal(
  principalId: string,
): Outcome<string, "invalid-link"> {
  return validId(principalId) ? ok(principalId) : failed("invalid-link");
}

/** Deterministic canonical entity key for a Slack user within a workspace/enterprise. */
export function chatLinkEntity(key: ChatLinkKey): string {
  return JSON.stringify([key.workspaceId, key.enterpriseId, key.chatUserId]);
}
