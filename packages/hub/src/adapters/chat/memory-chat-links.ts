// Scope: in-memory adapters for `ChatLinkStore`, `ChatInteractionJournal`, and
// the stand-in `ChatActorDirectory` (replaced by A6 `#3532` live directory grants).
import { failed, ok } from "../../core/outcome.ts";
import type {
  AdmitInteractionResult,
  AdmittedInteraction,
  ChatActorDirectory,
  ChatInteractionJournal,
} from "../../core/chat/bridge-types.ts";
import {
  validatePersistedInteractionInput,
  validateSettleInput,
} from "../../core/chat/bridge-validate.ts";
import {
  chatLinkEntity,
  type ChatIdentityLink,
  type ChatLinkStore,
  validateChatLinkKey,
  validateChatLinkPrincipal,
  validateUpsertChatLink,
} from "../../core/chat/links.ts";
import {
  refuse,
  succeed,
  type LiveViewerGrant,
} from "../../core/viewer/ports.ts";

export function createMemoryChatLinkStore(): ChatLinkStore {
  const links = new Map<string, ChatIdentityLink>();

  return {
    findLink(key) {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return checked;
      return ok(links.get(chatLinkEntity(checked.value)));
    },

    upsertLink(input) {
      const checked = validateUpsertChatLink(input);
      if (!checked.ok) return checked;
      const entity = chatLinkEntity(checked.value);
      links.set(entity, checked.value);
      return ok(checked.value);
    },

    revokeLink(input) {
      const checked = validateChatLinkKey(input);
      if (!checked.ok) return checked;
      if (!Number.isSafeInteger(input.revokedAtMs) || input.revokedAtMs < 0) {
        return failed("invalid-link");
      }
      const entity = chatLinkEntity(checked.value);
      const existing = links.get(entity);
      if (existing === undefined) return ok(false);
      links.set(entity, {
        ...existing,
        revokedAtMs: existing.revokedAtMs ?? input.revokedAtMs,
      });
      return ok(true);
    },

    eraseLink(key) {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return checked;
      return ok(links.delete(chatLinkEntity(checked.value)));
    },

    erasePrincipal(principalId) {
      const checked = validateChatLinkPrincipal(principalId);
      if (!checked.ok) return checked;
      let removed = 0;
      for (const [entity, link] of links.entries()) {
        if (link.principalId === checked.value) {
          links.delete(entity);
          removed += 1;
        }
      }
      return ok(removed);
    },
  };
}

export function createMemoryInteractionJournal(): ChatInteractionJournal {
  const entries = new Map<string, AdmittedInteraction>();
  const keyOf = (workspaceId: string, interactionId: string) =>
    JSON.stringify([workspaceId, interactionId]);

  return {
    admit(input) {
      const validatedInput =
        input.input === undefined
          ? undefined
          : validatePersistedInteractionInput(
              input.input,
              input.workspaceId,
              input.interactionId,
            );
      if (input.input !== undefined && validatedInput === undefined) {
        return failed("store-unavailable");
      }
      const key = keyOf(input.workspaceId, input.interactionId);
      const existing = entries.get(key);
      if (existing !== undefined) {
        if (existing.payloadDigest !== input.payloadDigest) {
          return ok<AdmitInteractionResult>({ kind: "payload-mismatch" });
        }
        return ok<AdmitInteractionResult>({
          kind: "existing",
          record: existing,
        });
      }
      const record: AdmittedInteraction = {
        workspaceId: input.workspaceId,
        interactionId: input.interactionId,
        payloadDigest: input.payloadDigest,
        status: "pending",
        admittedAtMs: input.nowMs,
        ...(validatedInput === undefined ? {} : { input: validatedInput }),
      };
      entries.set(key, record);
      return ok<AdmitInteractionResult>({ kind: "admitted", record });
    },

    settle(input) {
      const validated = validateSettleInput(input);
      if (validated === undefined) return failed("store-unavailable");
      const key = keyOf(input.workspaceId, input.interactionId);
      const existing = entries.get(key);
      if (existing === undefined || existing.status === "done")
        return ok(undefined);
      if (existing.status === "pending" || validated.status === "done") {
        const { workspaceId, interactionId, payloadDigest, admittedAtMs } =
          existing;
        entries.set(
          key,
          validated.status === "done"
            ? {
                workspaceId,
                interactionId,
                payloadDigest,
                admittedAtMs,
                status: "done",
                receipt: validated.receipt,
              }
            : {
                workspaceId,
                interactionId,
                payloadDigest,
                admittedAtMs,
                status: "refused",
                refusalCode: validated.refusalCode,
                refusalReason: validated.refusalReason,
              },
        );
      }
      return ok(undefined);
    },

    listPending(input) {
      const limit = Math.max(0, Math.min(input.limit ?? 100, 500));
      const pending = [...entries.values()]
        .filter(
          (entry) =>
            entry.workspaceId === input.workspaceId &&
            entry.status === "pending",
        )
        .sort(
          (a, b) =>
            a.admittedAtMs - b.admittedAtMs ||
            (a.interactionId < b.interactionId ? -1 : 1),
        )
        .slice(0, limit);
      return ok(pending);
    },

    pruneSettled(input) {
      const limit = Math.max(0, Math.min(input.limit ?? 500, 500));
      const targets = [...entries.entries()]
        .filter(
          ([, entry]) =>
            entry.workspaceId === input.workspaceId &&
            entry.status !== "pending" &&
            entry.admittedAtMs <= input.settledBeforeMs,
        )
        .sort(
          ([, a], [, b]) =>
            a.admittedAtMs - b.admittedAtMs ||
            (a.interactionId < b.interactionId ? -1 : 1),
        )
        .slice(0, limit);
      for (const [key] of targets) entries.delete(key);
      return ok(targets.length);
    },

    eraseSubject(input) {
      if (input.chatUserId === undefined && input.principalId === undefined) {
        return ok(0);
      }
      let removed = 0;
      for (const [key, entry] of entries.entries()) {
        if (
          input.workspaceId !== undefined &&
          entry.workspaceId !== input.workspaceId
        ) {
          continue;
        }
        const matchUser =
          input.chatUserId !== undefined &&
          (entry.input?.actor.chatUserId === input.chatUserId ||
            entry.receipt?.attribution.chatUserId === input.chatUserId);
        const matchPrincipal =
          input.principalId !== undefined &&
          entry.receipt?.attribution.principalId === input.principalId;
        if (matchUser || matchPrincipal) {
          entries.delete(key);
          removed += 1;
        }
      }
      return ok(removed);
    },
  };
}

/** Stand-in actor directory behind the `ChatActorDirectory` port until A6 (`#3532`) lands. */
export function createMemoryActorDirectory(
  initialGrants: readonly LiveViewerGrant[] = [],
): ChatActorDirectory & {
  setGrant(grant: LiveViewerGrant): void;
  revokeGrant(principalId: string): void;
} {
  const grants = new Map<string, LiveViewerGrant>();
  for (const grant of initialGrants) {
    grants.set(grant.principalId, grant);
  }
  return {
    resolveGrant({ principalId }) {
      const grant = grants.get(principalId);
      if (grant === undefined) {
        return refuse(
          "unauthorized",
          "No active Hub directory grant exists for this linked principal.",
        );
      }
      return succeed(grant);
    },
    setGrant(grant) {
      grants.set(grant.principalId, grant);
    },
    revokeGrant(principalId) {
      grants.delete(principalId);
    },
  };
}
