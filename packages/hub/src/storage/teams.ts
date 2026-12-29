// Scope: the decisions about teams: create, replace or remove one, or try that
// without effect. The server's own command and an agent's token make the same
// one. Whoever a change takes a machine from gets a new grant revision with it,
// so an open page starts over and nothing prepared under the wider scope is
// admitted.
import {
  MAX_TEAM_GROUPS,
  MAX_TEAM_HOSTS,
  MAX_TEAM_WRITES_PER_HOUR,
  MAX_TEAMS,
} from "@jig/protocol/teams";
import { type GroupTeam, teamDifference } from "../core/viewer/group-access.ts";
import { uniqueSorted } from "../core/viewer/sorted.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  changed,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { insertEvent, readEnrollment } from "./enrollment-records.ts";
import { canonicalJson, quarantined } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  forgetTeamChanges,
  readDamagedTeams,
  readTeam,
  readTeamAt,
  readTeamChanges,
  readTeamRows,
  readTeams,
  readTeamWrite,
  type StoredTeam,
  type TeamChangePosition,
  type TeamWrite,
  teamWriteName,
  teamWritesSince,
} from "./team-records.ts";
import { readMapping, renewNarrowed } from "./viewers.ts";

const HOUR_MS = 3_600_000;
/** How long the history keeps a change, and a spent key: 24 months. */
export const TEAM_HISTORY_MS = 730 * 24 * HOUR_MS;

type Terms = Pick<GroupTeam, "groups" | "hostIds">;

/** Who asks. A token names what it changes and a key of its own; only the
 * administrator on the server may leave that out. */
export type TeamAuthor =
  | { readonly administrator: string }
  | {
      readonly principalId: string;
      readonly tokenId: string;
      readonly idempotencyKey: string;
      /** The revision it changes, or `none` for a team that is new. */
      readonly expected: number | "none";
      /** Whether the token still gives the right, asked inside the decision. */
      readonly mayStill: () => boolean;
    };

export interface TeamRequest {
  readonly teamId: string;
  /** What the team is to be, or null to remove it. */
  readonly terms: Terms | null;
  readonly author: TeamAuthor;
}

const sameTerms = (one: Terms, other: Terms) =>
  canonicalJson([one.groups, one.hostIds]) ===
  canonicalJson([other.groups, other.hostIds]);

/** A request that no retry helps, with the words that say why. */
const invalid = (problem: string) =>
  ({ ...refuse("outside-scope"), problem }) as const;

function termsProblem(db: Queries, { groups, hostIds }: Terms) {
  if (!groups.length || groups.length > MAX_TEAM_GROUPS)
    return `a team has 1 to ${MAX_TEAM_GROUPS} groups`;
  if (hostIds.length > MAX_TEAM_HOSTS)
    return `a team has at most ${MAX_TEAM_HOSTS} machines`;
  for (const hostId of hostIds) {
    const host = readEnrollment(db, hostId);
    if (host?.status !== "active")
      return `no enrolled machine has the ID ${hostId}`;
    if (host.hostKind !== "shared")
      return `${hostId} is a personal machine, and a team has shared machines only`;
  }
  return undefined;
}

/** The terms as they are stored: each name once, in one order. */
const inOrder = (terms: Terms | null): Terms | null =>
  terms && {
    groups: uniqueSorted(terms.groups),
    hostIds: uniqueSorted(terms.hostIds),
  };

/** What a write by token was asked, and the name under which its key is kept. */
function keyed({ teamId, terms, author }: TeamRequest) {
  if ("administrator" in author) return undefined;
  const { principalId, idempotencyKey, expected } = author;
  const asked = canonicalJson({ teamId, terms: inOrder(terms), expected });
  return {
    ...author,
    name: teamWriteName(principalId, idempotencyKey),
    digest: digestBytes(new TextEncoder().encode(asked)),
  };
}

type Keyed = NonNullable<ReturnType<typeof keyed>>;
type Prior = ReturnType<typeof readTeam>;
// A damaged team stands until somebody replaces or removes it.
const stands = (prior: Prior): prior is NonNullable<Prior> =>
  prior !== undefined && prior.team?.status !== "removed";

/** Why this token may not write now, or that its key was used already. */
function tokenRefusal(db: Queries, token: Keyed) {
  if (!token.mayStill()) return refuse("grant-unavailable");
  const spent = readTeamWrite(db, token.name);
  return spent && { ...refuse("key-reused"), spent };
}

/** Whether the team is still what the writer read, and not too soon again. */
function turnRefusal(
  db: Queries,
  { expected, principalId }: Keyed,
  prior: Prior,
  nowMs: number,
) {
  if (expected === "none") {
    if (stands(prior)) return refuse("stale-revision");
  } else {
    if (!stands(prior)) return refuse("not-found");
    if (prior.revision !== expected) return refuse("stale-revision");
  }
  const since = nowMs - HOUR_MS;
  return teamWritesSince(db, principalId, since) >= MAX_TEAM_WRITES_PER_HOUR
    ? refuse("rate-limited")
    : undefined;
}

/** What is wrong with the terms themselves, whoever asks for them. */
function contentRefusal(db: Queries, terms: Terms | null, prior: Prior) {
  if (!terms) return prior ? undefined : refuse("not-found");
  const problem = termsProblem(db, terms);
  if (problem) return invalid(problem);
  return !stands(prior) && readTeamRows(db).length >= MAX_TEAMS
    ? invalid(`the Hub keeps at most ${MAX_TEAMS} teams`)
    : undefined;
}

/** Every check of a change, in their order, and what it would make. It only
 * reads, so a trial is this and nothing more. */
function plan(db: Queries, request: TeamRequest, nowMs: number) {
  const { teamId, author } = request;
  const terms = inOrder(request.terms);
  const token = keyed(request);
  const prior = readTeam(db, teamId);
  const refusal =
    (token && tokenRefusal(db, token)) ??
    (terms && quarantined(db, nowMs) ? refuse("quarantine-active") : null) ??
    (token && turnRefusal(db, token, prior, nowMs)) ??
    contentRefusal(db, terms, prior);
  if (refusal) return refusal;
  const team: StoredTeam = {
    version: 1,
    teamId,
    ...(terms ?? { groups: [], hostIds: [] }),
    status: terms ? "active" : "removed",
    revision: (prior?.revision ?? 0) + 1,
    ...("administrator" in author
      ? { actor: author.administrator }
      : { actor: author.principalId, tokenId: author.tokenId }),
  };
  const before = {
    grants: readMapping(db)?.record.grants ?? [],
    teams: readTeams(db),
  };
  const others = before.teams.filter((one) => one.teamId !== teamId);
  const after = terms ? [...others, team] : others;
  return { ok: true, token, prior: prior?.team, team, before, after } as const;
}

export function teamOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  return {
    teams: () => readQuery(() => readTeams(read)),
    damagedTeams: () => readQuery(() => readDamagedTeams(read)),
    teamRows: () => readQuery(() => readTeamRows(read)),
    teamChanges: (limit: number, after?: TeamChangePosition) =>
      readQuery(() => readTeamChanges(read, limit, after)),

    /** What this change would do. It stores nothing and promises nothing. */
    tryTeam(request: TeamRequest) {
      return readQuery(() => {
        const planned = plan(read, request, clock());
        if (!planned.ok) return planned;
        const { before, after, prior, team } = planned;
        const groups = uniqueSorted([...(prior?.groups ?? []), ...team.groups]);
        const { withoutGrant, ...difference } = teamDifference(
          before,
          after,
          groups,
        );
        return {
          ...unchanged,
          ...difference,
          withoutGrant: withoutGrant.filter((group) =>
            team.groups.includes(group),
          ),
        };
      });
    },

    /** Make this team exactly this, or remove it. A write by token leaves one
     * change in the history, and its key answers again what it answered first.
     * Its revisions go on after a removal, so a team made again under the name
     * is never taken for the one that ended. The caller may report the change
     * only after every partition applied the new grant revisions. */
    changeTeam(request: TeamRequest) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const planned = plan(tx, request, nowMs);
        if (!planned.ok) {
          if (!("spent" in planned)) return planned;
          const { spent } = planned;
          const first =
            spent.digest === keyed(request)?.digest &&
            readTeamAt(tx, spent.teamId, spent.revision);
          return first
            ? { ...unchanged, team: first, narrowed: [] }
            : refuse("key-reused");
        }
        const { token, prior, team, before, after } = planned;
        if (!token && prior?.status === team.status && sameTerms(prior, team))
          return { ...unchanged, team: prior, narrowed: [] };
        const { teamId, revision, actor } = team;
        insertEvent(tx, "team", teamId, revision, teamId, nowMs, team);
        if (token) {
          const { name, principalId, digest } = token;
          const body: TeamWrite = { version: 1, digest, teamId, revision };
          insertEvent(tx, "team-write", name, 1, principalId, nowMs, body);
        }
        forgetTeamChanges(tx, nowMs - TEAM_HISTORY_MS);
        const { grants } = before;
        const narrowed = renewNarrowed(
          tx,
          before,
          { grants, teams: after },
          actor,
          nowMs,
        );
        return { ...changed, team, narrowed };
      });
    },
  };
}
