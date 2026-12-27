import { digestBytes } from "../recovery-log/integrity.ts";

export const CHAT_LINK_FAMILY = "chat-link";
export const CHAT_LINK_OBJECT_PREFIX = "chat-link:";
export const ACTION_DESTINATION_PREFIX = "slack-action:";
/** Stands before the status that is left of a receipt with its contents inline. */
export const REDACTED_RECEIPT_PREFIX = "legacy-inline:";

export function chatLinkObject(entity: string): string {
  return `${CHAT_LINK_OBJECT_PREFIX}${digestBytes(new TextEncoder().encode(entity))}`;
}

export function isHashedChatLinkEntity(entity: string): boolean {
  return entity.startsWith(CHAT_LINK_OBJECT_PREFIX);
}
