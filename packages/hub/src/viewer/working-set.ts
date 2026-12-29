// Scope: `working-set` (POST /feed/working-set), where a signed-in person keeps
// the repositories they choose to see. The Hub only keeps the choice: no list
// here looks at it, and the page narrows its own lists by it. A person's rights
// come first, so an answer never names a repository they can't read.
import type { WorkingSetRequest } from "@jig/protocol/working-set";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { repositoriesWith } from "../core/viewer/access.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { isRefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { WorkingSetEntry } from "../storage/viewer-working-set.ts";
import { viewerLimiter } from "./limit.ts";
import { checkAuthority } from "./recovery-authority.ts";

function refusal(code: string): RequestRefusal {
  if (code === "busy") return new RequestRefusal("hub-busy");
  if (code === "grant-unavailable") return new RequestRefusal("grant-changed");
  return new RequestRefusal(isRefusalCode(code) ? code : "recovery-paused");
}

/** The entries for the named repositories. A hidden name and an absent one get
 * the same refusal. */
function entriesFor(
  names: readonly string[],
  readable: readonly WorkingSetEntry[],
): WorkingSetEntry[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const found = readable.filter(({ repoId }) =>
    wanted.has(repoId.toLowerCase()),
  );
  if (found.length !== wanted.size) throw new RequestRefusal("outside-scope");
  return found;
}

/** The source's ID decides where both have one, so a choice follows a rename
 * and never means a new repository under the old name. */
const isChosen = (
  entries: readonly WorkingSetEntry[],
  { repoId, repositoryId }: WorkingSetEntry,
) =>
  entries.some((entry) =>
    entry.repositoryId && repositoryId
      ? entry.repositoryId === repositoryId
      : entry.repoId === repoId,
  );

export function workingSetHandlers({
  hub,
  viewers,
  repositories,
  now,
}: {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "viewerWorkingSet" | "setViewerWorkingSet"
  >;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}): Readonly<Record<"working-set", HubHandler>> {
  const admit = viewerLimiter(now);
  const ids = new Map(repositories.map((r) => [r.repoId, r.repositoryId]));
  /** What the person may read, as a choice names it. */
  const readableBy = (access: ViewerAccess): WorkingSetEntry[] =>
    repositoriesWith(access, "work.read").map((repoId) => {
      const repositoryId = ids.get(repoId.toLowerCase());
      return repositoryId ? { repoId, repositoryId } : { repoId };
    });
  return {
    async "working-set"(request) {
      const { access } = sessionOf(request);
      const { principalId } = access;
      const { id, payload } = request.message as WorkingSetRequest;
      const leave = admit(principalId);
      if (typeof leave !== "function")
        throw new RequestRefusal(
          leave.code === "rate-limited" ? "rate-limited" : "hub-busy",
          leave.retryMs,
        );
      try {
        await checkAuthority(hub, request.signal);
        viewerValue(viewers.verifyAccess(access));
        const readable = readableBy(access);
        const { repositories: names, expectedRevision } = payload;
        if (names !== undefined && expectedRevision !== undefined) {
          const saved = await hub.setViewerWorkingSet({
            principalId,
            entries: names && entriesFor(names, readable),
            expectedRevision,
            // The grant may have ended while the save waited its turn.
            verify: () =>
              !request.signal.aborted && viewers.verifyAccess(access).ok,
          });
          request.signal.throwIfAborted();
          if (!saved.ok) throw refusal(saved.code);
          // Again before the answer, which names what the person may read.
          await checkAuthority(hub, request.signal);
          viewerValue(viewers.verifyAccess(access));
        }
        const { revision, entries } = hub.viewerWorkingSet(principalId);
        const chosen = entries && readable.filter((r) => isChosen(entries, r));
        return {
          status: 200,
          message: {
            kind: "working-set",
            v: 1,
            id: crypto.randomUUID(),
            replyTo: id,
            payload: {
              repositories: chosen?.map(({ repoId }) => repoId) ?? null,
              revision,
            },
          },
        };
      } finally {
        leave();
      }
    },
  };
}
