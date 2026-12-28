// Scope: SQLite adapters for `ChatLinkStore` (stored in `event_record` under
// registered family `chat-link` in the `directory` partition) and
// `ChatInteractionJournal` (stored in `pending_delivery` in the `work`
// partition under a disjoint `slack-action:` destination prefix). Every
// mutation runs through the Hub's recovered coordinator (`RecoveredHubStorage`)
// so writes are fenced and appended to the independent recovery log before
// acknowledgement, and link erasures persist durable purge markers.
import { failed, ok } from "../../core/outcome.ts";
import type { ChatInteractionJournal } from "../../core/chat/bridge-types.ts";
import type { ChatLinkStore } from "../../core/chat/links.ts";
import type { RecoveredHubStorage } from "../../storage/recovered.ts";

export interface SqliteChatStoreOptions {
  readonly onDiagnostic?: (event: {
    readonly phase: string;
    readonly code: string;
  }) => void;
}

function reportDiagnostic(
  report: SqliteChatStoreOptions["onDiagnostic"],
  phase: string,
  code: string,
): void {
  try {
    report?.({ phase, code });
  } catch {
    // Diagnostics never alter store outcomes.
  }
}

function errorCode(error: unknown): string {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)
    ? code
    : "unexpected-exception";
}

export function createSqliteChatLinkStore(
  storage: RecoveredHubStorage,
  options: SqliteChatStoreOptions = {},
): ChatLinkStore {
  return {
    async findLink(key) {
      try {
        const result = await storage.findChatLink(key);
        if (!result.ok) {
          if (result.code === "invalid-link") return failed("invalid-link");
          reportDiagnostic(options.onDiagnostic, "findLink", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "findLink", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async upsertLink(input) {
      try {
        const result = await storage.upsertChatLink(input);
        if (!result.ok) {
          if (result.code === "invalid-link") return failed("invalid-link");
          reportDiagnostic(options.onDiagnostic, "upsertLink", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "upsertLink", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async revokeLink(input) {
      try {
        const result = await storage.revokeChatLink(input);
        if (!result.ok) {
          if (result.code === "invalid-link") return failed("invalid-link");
          reportDiagnostic(options.onDiagnostic, "revokeLink", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "revokeLink", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async eraseLink(key) {
      try {
        const result = await storage.eraseChatLink(key);
        if (!result.ok) {
          if (result.code === "invalid-link") return failed("invalid-link");
          reportDiagnostic(options.onDiagnostic, "eraseLink", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "eraseLink", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async erasePrincipal(principalId) {
      try {
        const result = await storage.eraseChatPrincipal(principalId);
        if (!result.ok) {
          if (result.code === "invalid-link") return failed("invalid-link");
          reportDiagnostic(options.onDiagnostic, "erasePrincipal", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "erasePrincipal",
          errorCode(error),
        );
        return failed("store-unavailable");
      }
    },
  };
}

export function createSqliteInteractionJournal(
  storage: RecoveredHubStorage,
  options: SqliteChatStoreOptions = {},
): ChatInteractionJournal {
  return {
    async admit(input) {
      try {
        const result = await storage.admitChatInteraction(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "admit", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "admit", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async acknowledge(input) {
      try {
        const result = await storage.acknowledgeChatInteraction(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "acknowledge", result.code);
          return failed("store-unavailable");
        }
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "acknowledge", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async deferPending(input) {
      try {
        const result = await storage.deferPendingChatInteraction(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "deferPending", result.code);
          return failed("store-unavailable");
        }
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "deferPending",
          errorCode(error),
        );
        return failed("store-unavailable");
      }
    },

    async recordSubject(input) {
      try {
        const result = await storage.recordChatInteractionSubject(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "recordSubject", result.code);
          return failed("store-unavailable");
        }
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "recordSubject",
          errorCode(error),
        );
        return failed("store-unavailable");
      }
    },

    async settle(input) {
      try {
        const result = await storage.settleChatInteraction(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "settle", result.code);
          return failed("store-unavailable");
        }
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "settle", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async listPending(input) {
      try {
        const result = await storage.listPendingChatInteractions(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "listPending", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "listPending", errorCode(error));
        return failed("store-unavailable");
      }
    },

    async pruneSettled(input) {
      try {
        const result = await storage.pruneSettledChatInteractions(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "pruneSettled", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "pruneSettled",
          errorCode(error),
        );
        return failed("store-unavailable");
      }
    },

    async eraseSubject(input) {
      try {
        const result = await storage.eraseChatInteractionSubject(input);
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "eraseSubject", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "eraseSubject",
          errorCode(error),
        );
        return failed("store-unavailable");
      }
    },
  };
}
