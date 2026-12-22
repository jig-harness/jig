import {
  type LiveViewerGrant,
  refuse,
  succeed,
  type ViewerFailure,
  type ViewerResult,
  type ViewerTokenDirectory,
  type ViewerTokenTransaction,
} from "../../core/viewer/ports.ts";
import type {
  Decision,
  RecoveredHubStorage,
  StoredViewer,
} from "../../storage/index.ts";
import { viewerScopeDigest } from "../../storage/viewers.ts";

/** What a viewer decision the storage did not take becomes for the viewer. */
export function viewerDecisionFailure(
  decision: Extract<Decision, { ok: false }>,
): ViewerFailure {
  switch (decision.code) {
    case "busy":
      return refuse("hub-busy", "The Hub directory is locked.");
    case "grant-unavailable":
      return refuse("grant-changed", "The viewer grant changed meanwhile.");
    case "credential-revoked":
      return refuse("unauthorized", "The session or token has ended.");
    case "quarantine-active":
      return refuse("quarantine-active", "The Hub admits nothing new yet.");
    default:
      return refuse(
        "recovery-paused",
        "The Hub could not record the change in its recovery log.",
      );
  }
}

const paused = refuse(
  "recovery-paused",
  "The Hub cannot verify its recovery state.",
);

function liveGrant(viewer: StoredViewer): LiveViewerGrant {
  const { version: _version, status: _status, ...grant } = viewer;
  return { ...grant, scopeDigest: viewerScopeDigest(viewer) };
}

/** Run the writes of one viewer in order. The Hub is the only process that
 * writes viewers, so what a write read stays true until it commits. */
function inTurn() {
  const turns = new Map<string, Promise<void>>();
  return async <T>(principalId: string, run: () => Promise<T>): Promise<T> => {
    const previous = turns.get(principalId);
    const done = Promise.withResolvers<void>();
    turns.set(principalId, done.promise);
    await previous;
    try {
      return await run();
    } finally {
      if (turns.get(principalId) === done.promise) turns.delete(principalId);
      done.resolve();
    }
  };
}

/** Listeners a change of a viewer's grant or tokens wakes. */
function viewerChanges() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    subscribe(principalId: string, changed: () => void) {
      const open = listeners.get(principalId) ?? new Set();
      listeners.set(principalId, open.add(changed));
      return () => {
        open.delete(changed);
        if (!open.size && listeners.get(principalId) === open)
          listeners.delete(principalId);
      };
    },
    announce(principalId: string) {
      for (const changed of listeners.get(principalId) ?? []) changed();
    },
  };
}

/** Viewer tokens as decisions of the recovered coordinator. */
export function createRecoveredViewerDirectory(hub: RecoveredHubStorage) {
  const turn = inTurn();
  const changes = viewerChanges();

  function currentGrant(principalId: string): ViewerResult<LiveViewerGrant> {
    if (!hub.serving()) return paused;
    const viewer = hub.findViewer(principalId);
    return viewer?.status === "active"
      ? succeed(liveGrant(viewer))
      : refuse("outside-scope", "The Hub grants this viewer nothing.");
  }

  async function store(
    principalId: string,
    signal: AbortSignal,
    write: () => Promise<Decision>,
  ): Promise<ViewerResult<undefined>> {
    if (signal.aborted)
      return refuse("deadline-passed", "The request expired before admission.");
    const stored = await write();
    changes.announce(principalId);
    return stored.ok ? succeed(undefined) : viewerDecisionFailure(stored);
  }

  function transaction(grant: LiveViewerGrant): ViewerTokenTransaction {
    const { principalId } = grant;
    return {
      grant,
      token(tokenId) {
        const token = hub.findToken(tokenId);
        return token?.principalId === principalId ? token : undefined;
      },
      activeCount: (nowMs) => hub.tokensOf(principalId, nowMs).length,
      listAfter: (after, limit) => hub.tokensAfter(principalId, after, limit),
      spent: (operation, key) =>
        hub.tokenKeySpent(principalId, `${operation}:${key}`),
      issue: (record, key, signal, proof) =>
        store(principalId, signal, () =>
          hub.admitToken(record, `issue:${key}`, { proof }),
        ),
      rotate: (prior, successor, key, signal, proof) =>
        store(principalId, signal, () =>
          hub.admitToken(successor, `refresh:${key}`, { prior, proof }),
        ),
      revoke: (tokenId, revokedAtMs, signal, proof) =>
        store(principalId, signal, () =>
          hub.revokeToken(principalId, tokenId, revokedAtMs, proof),
        ),
    };
  }

  const directory: ViewerTokenDirectory = {
    find(hash) {
      if (!hub.serving()) return paused;
      const token = hub.findTokenByHash(hash);
      if (!token)
        return refuse("unauthorized", "The viewer credential is unknown.");
      const grant = currentGrant(token.principalId);
      if (!grant.ok)
        return refuse("token-revoked", "The viewer's grant was revoked.");
      return succeed({
        token,
        grant: grant.value,
        teamIds: [],
        visibleHostIds: visibleHosts(hub, grant.value),
      });
    },
    async read(principalId, _signal, read) {
      const grant = currentGrant(principalId);
      return grant.ok ? await read(transaction(grant.value)) : grant;
    },
    write: (principalId, _signal, decide) =>
      turn(principalId, async () => {
        const grant = currentGrant(principalId);
        return grant.ok ? await decide(transaction(grant.value)) : grant;
      }),
    subscribe: (principalId, _tokenId, changed) =>
      changes.subscribe(principalId, changed),
  };
  return Object.assign(directory, {
    currentGrant,
    announce: changes.announce,
  });
}

/** There is no personal-host owner or team directory on this Hub. */
export function visibleHosts(
  hub: Pick<RecoveredHubStorage, "enrollments">,
  {
    fleetScope,
    repositories,
  }: Pick<LiveViewerGrant, "fleetScope" | "repositories">,
): string[] {
  if (fleetScope === "none" || fleetScope === "team-scoped") return [];
  return hub
    .enrollments()
    .filter(
      ({ status, hostKind, scope }) =>
        status === "active" &&
        (fleetScope === "all" ||
          (hostKind === "shared" &&
            scope.repositories.some((repo) => repositories.includes(repo)))),
    )
    .map(({ hostId }) => hostId);
}
