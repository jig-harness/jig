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
  chatLinkEntity,
  type ChatIdentityLink,
  type ChatLinkStore,
  validateChatLinkKey,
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
  };
}

export function createMemoryInteractionJournal(): ChatInteractionJournal {
  const entries = new Map<string, AdmittedInteraction>();
  const keyOf = (workspaceId: string, interactionId: string) =>
    JSON.stringify([workspaceId, interactionId]);

  return {
    admit(input) {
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
      };
      entries.set(key, record);
      return ok<AdmitInteractionResult>({ kind: "admitted", record });
    },

    settle(input) {
      const key = keyOf(input.workspaceId, input.interactionId);
      const existing = entries.get(key);
      if (existing === undefined || existing.status === "done")
        return ok(undefined);
      if (existing.status === "pending" || input.status === "done") {
        const { workspaceId, interactionId, payloadDigest, admittedAtMs } =
          existing;
        entries.set(key, {
          workspaceId,
          interactionId,
          payloadDigest,
          admittedAtMs,
          status: input.status,
          ...(input.receipt === undefined ? {} : { receipt: input.receipt }),
          ...(input.refusalCode === undefined
            ? {}
            : { refusalCode: input.refusalCode }),
          ...(input.refusalReason === undefined
            ? {}
            : { refusalReason: input.refusalReason }),
        });
      }
      return ok(undefined);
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
