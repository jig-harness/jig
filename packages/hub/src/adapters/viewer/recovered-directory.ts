import type { GroupAccess } from "../../core/viewer/group-access.ts";
import { joined } from "../../core/viewer/access.ts";
import {
  type GrantPart,
  type LiveViewerGrant,
  refuse,
  succeed,
  type ViewerFailure,
  type ViewerResult,
  type ViewerStanding,
  type ViewerTokenDirectory,
  type ViewerTokenTransaction,
} from "../../core/viewer/ports.ts";
import type {
  Decision,
  RecoveredHubStorage,
  StoredSession,
  StoredViewer,
} from "../../storage/index.ts";
import { hasTerms, viewerScopeDigest } from "../../storage/viewers.ts";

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

/** The person's own terms, whatever their end date says. */
export function ownGrant(viewer: StoredViewer): LiveViewerGrant {
  const {
    version: _version,
    status: _status,
    signInEndsAtMs: _signIn,
    ...grant
  } = viewer;
  return { ...grant, scopeDigest: viewerScopeDigest(viewer) };
}

/** Beside a group part, the person's own terms count only while they last, and
 * so does the GitHub login that came with them. */
function ownPart(
  own: LiveViewerGrant,
  nowMs: number,
  hosts: (part: Pick<GrantPart, "fleetScope" | "repositories">) => string[],
) {
  const { forgeLogin, forgeLogins, workIdentities, ...rest } = own;
  if (!own.capabilities.length || own.expiresAtMs <= nowMs)
    return { grant: rest, parts: [] };
  const { repositories, capabilities, fleetScope, expiresAtMs } = own;
  const visibleHostIds = hosts(own);
  return {
    grant: own,
    parts: [
      { repositories, capabilities, fleetScope, visibleHostIds, expiresAtMs },
    ],
  };
}

export interface GrantSources {
  readonly groups?: GroupAccess | undefined;
  readonly now: () => number;
}

/** Whether a person may use a topic now, in one read that answers the same for
 * a topic that is closed to them and for one that does not exist. */
export type PersonReachesTopic = (
  principalId: string,
  topicId: string,
) => boolean | Promise<boolean>;

/** A person uses the active topics that they own. Someone who has no number in
 * any topic reaches none, and neither does one whose number cannot be read. */
const ownTopics =
  (
    hub: Pick<RecoveredHubStorage, "findTopicPerson" | "personOwnsTopic">,
  ): PersonReachesTopic =>
  async (principalId, topicId) => {
    const person = await hub.findTopicPerson(principalId);
    return (
      person.ok &&
      person.value !== undefined &&
      hub.personOwnsTopic(person.value, topicId)
    );
  };

/** What a person holds now: their own terms, and through this session what the
 * running mapping gives its groups. Without a group part it is the stored
 * grant, whose end date the caller checks. */
export function grantReader(
  hub: Pick<RecoveredHubStorage, "findViewer" | "findSession" | "enrollments">,
  { groups, now }: GrantSources,
) {
  const partsOf = (session: StoredSession | undefined): GrantPart[] => {
    if (!groups || !session?.groups) return [];
    const { sessionHash, expiresAtMs } = session;
    return groups.partsOf(session.groups).map(({ teamHostIds, ...part }) => ({
      ...part,
      visibleHostIds: visibleHosts(hub, part, teamHostIds),
      expiresAtMs,
      sessionHash,
    }));
  };
  return (
    principalId: string,
    sessionHash?: string,
  ): LiveViewerGrant | undefined => {
    const viewer = hub.findViewer(principalId);
    if (viewer?.status !== "active") return undefined;
    const own = ownGrant(viewer);
    const session =
      sessionHash === undefined ? undefined : hub.findSession(sessionHash);
    const given =
      viewer.principalKind === "human" && session?.principalId === principalId
        ? partsOf(session)
        : [];
    if (!given.length) return hasTerms(viewer) ? own : undefined;
    const personal = ownPart(own, now(), (part) => visibleHosts(hub, part));
    const parts = [...personal.parts, ...given];
    const { visibleHostIds: _hosts, ...union } = joined(parts);
    return {
      ...personal.grant,
      ...union,
      expiresAtMs: Math.max(...parts.map(({ expiresAtMs }) => expiresAtMs)),
      parts,
    };
  };
}

export type GrantReader = ReturnType<typeof grantReader>;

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
export function createRecoveredViewerDirectory(
  hub: RecoveredHubStorage,
  sources: GrantSources & {
    /** Left out, it is asked of the topics that the Hub stores. */
    readonly personReachesTopic?: PersonReachesTopic | undefined;
    /** How the permanent log names a topic in a token's row. */
    readonly topicMark: (topicId: string, tokenId: string) => string;
  },
) {
  const { personReachesTopic = ownTopics(hub), topicMark } = sources;
  const grantNow = grantReader(hub, sources);
  const turn = inTurn();
  const changes = viewerChanges();

  function currentGrant(
    principalId: string,
    sessionHash?: string,
  ): ViewerResult<LiveViewerGrant> {
    if (!hub.serving()) return paused;
    const grant = grantNow(principalId, sessionHash);
    return grant
      ? succeed(grant)
      : refuse("outside-scope", "The Hub grants this viewer nothing.");
  }

  /** The grant with the group part of this session, or of the one that made
   * this token. */
  const standingGrant = (
    principalId: string,
    { sessionHash, tokenHash }: ViewerStanding = {},
  ) =>
    currentGrant(
      principalId,
      tokenHash ? hub.findTokenByHash(tokenHash)?.sessionHash : sessionHash,
    );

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
      grantOf: (token) => grantNow(principalId, token.sessionHash),
      token(tokenId) {
        const token = hub.findToken(tokenId);
        return token?.principalId === principalId ? token : undefined;
      },
      async markOfTopic(topicId, tokenId) {
        return (await personReachesTopic(principalId, topicId))
          ? topicMark(topicId, tokenId)
          : undefined;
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
      const grant = currentGrant(token.principalId, token.sessionHash);
      if (!grant.ok)
        return refuse("token-revoked", "The viewer's grant was revoked.");
      return succeed({
        token,
        grant: grant.value,
        visibleHostIds: visibleHosts(hub, grant.value),
      });
    },
    async read(principalId, _signal, read, standing) {
      const grant = standingGrant(principalId, standing);
      return grant.ok ? await read(transaction(grant.value)) : grant;
    },
    write: (principalId, _signal, decide, standing) =>
      turn(principalId, async () => {
        const grant = standingGrant(principalId, standing);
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

type Shown = Pick<
  ReturnType<RecoveredHubStorage["enrollments"]>[number],
  "hostId" | "hostKind" | "scope"
>;

/** The machines that a grant, or one part of it, shows. Every view of machines
 * gets them from here. `teamHostIds` are those of the teams that name the
 * part's group, so nobody's own terms have any. A personal machine is in no
 * team: this Hub does not know its owner. */
export function visibleHosts(
  hub: Pick<RecoveredHubStorage, "enrollments">,
  {
    fleetScope,
    repositories,
  }: Pick<LiveViewerGrant, "fleetScope" | "repositories">,
  teamHostIds: readonly string[] = [],
): string[] {
  if (fleetScope === "none") return [];
  const shows = ({ hostId, hostKind, scope }: Shown): boolean => {
    switch (fleetScope) {
      case "all":
        return true;
      case "team-scoped":
        return hostKind === "shared" && teamHostIds.includes(hostId);
      case "owned":
        return (
          hostKind === "shared" &&
          scope.repositories.some((repo) => repositories.includes(repo))
        );
    }
  };
  return hub
    .enrollments()
    .filter((host) => host.status === "active" && shows(host))
    .map(({ hostId }) => hostId);
}
