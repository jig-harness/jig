// Scope: setting up teams with an agent's token: `teams.list`, `teams.create`,
// `teams.replace`, `teams.remove` and `teams.history`. Who may write is asked
// before any team is looked up, so a refused caller learns of none.
import {
  type ListedTeam,
  MAX_TEAMS_PAGE,
  MAX_TEAMS_REPLY_BYTES,
  type TeamCalls,
  type TeamChange,
  type TeamWriteResult,
} from "@jig/protocol/teams";
import { viewerCursors } from "../adapters/viewer/cursor.ts";
import { configuresTeams, hostAccess } from "../core/viewer/access.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { TeamChangePosition } from "../storage/team-records.ts";
import type { TeamRequest } from "../storage/teams.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import type { IdentityContext } from "./context.ts";
import { reply } from "./joins.ts";
import { viewerValue } from "./refusals.ts";
import { acceptedTeam, type TeamChanges } from "./team-administration.ts";
import { sessionOf } from "./viewer-handlers.ts";
import { viewerName } from "./viewer-names.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** The token that a request was made with. */
const tokenOf = (access: ViewerAccess): string | undefined =>
  "tokenId" in access ? String(access.tokenId) : undefined;

/** As many of these as one answer holds, and whether that is all. */
function fitting<T>(items: readonly T[], limit: number) {
  let room = MAX_TEAMS_REPLY_BYTES - 16_384;
  const shown: T[] = [];
  for (const item of items.slice(0, limit)) {
    room -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (room < 0 && shown.length) break;
    shown.push(item);
  }
  return { shown, isAll: shown.length === items.length };
}

const isPosition = (value: unknown): value is TeamChangePosition =>
  typeof value === "object" &&
  value !== null &&
  "atMs" in value &&
  "teamId" in value &&
  "revision" in value;

export function teamHandlers(
  context: Pick<IdentityContext, "hub" | "now" | "random"> & IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess" | "feedKey">,
  change: TeamChanges,
): Readonly<Record<keyof TeamCalls, HubHandler>> {
  const { hub } = context;
  const cursors = viewerCursors(viewers.feedKey);

  /** Who asks, under the grant as it is now. */
  async function accessOf(request: HubRequest) {
    const { access } = sessionOf(request);
    if (!tokenOf(access)) throw new RequestRefusal("outside-scope");
    await checkAuthority(hub, request.signal);
    viewerValue(viewers.verifyAccess(access));
    return access;
  }
  async function configurerOf(request: HubRequest) {
    const access = await accessOf(request);
    if (!configuresTeams(access)) throw new RequestRefusal("outside-scope");
    return access;
  }

  /** A cursor serves one call of one token under one grant. */
  const purposeOf = (kind: string, access: ViewerAccess) =>
    JSON.stringify([
      kind,
      tokenOf(access),
      access.grantRevision,
      access.scopeDigest,
    ]);
  function positionIn(
    kind: string,
    access: ViewerAccess,
    cursor: string | undefined,
  ): TeamChangePosition | undefined {
    if (cursor === undefined) return undefined;
    const opened = cursors.open(purposeOf(kind, access), cursor);
    if (!opened.ok || !isPosition(opened.value))
      throw new RequestRefusal("cursor-invalid");
    return opened.value;
  }
  function nextCursor(
    kind: string,
    access: ViewerAccess,
    isAll: boolean,
    last: TeamChangePosition | undefined,
  ) {
    return {
      nextCursor:
        isAll || !last ? null : cursors.seal(purposeOf(kind, access), last),
    };
  }

  /** The teams that this caller reads: a member their own, by name and with the
   * machines they see. Only who sets up teams reads the rest. */
  function listed(access: ViewerAccess): ListedTeam[] {
    if (!configuresTeams(access))
      return hub
        .teams()
        .filter(({ teamId }) => access.teamIds.includes(teamId))
        .map(({ teamId, hostIds }) => ({
          teamId,
          hostIds: hostIds.filter((one) => hostAccess(access, one)),
        }));
    return hub.teamRows().map(({ teamId, revision, team }) => ({
      teamId,
      teamRevision: revision,
      ...(team
        ? { status: "active", groups: team.groups, hostIds: team.hostIds }
        : { status: "damaged" }),
    }));
  }

  /** One write or its trial, by the same request. */
  const write =
    <Kind extends "teams.create" | "teams.replace" | "teams.remove">(
      asked: (
        payload: TeamCalls[Kind]["request"]["payload"],
      ) => Pick<TeamRequest, "terms"> & { readonly expected: number | "none" },
    ): HubHandler =>
    async (request) => {
      const access = await configurerOf(request);
      const message = request.message as TeamCalls[Kind]["request"];
      const { teamId, idempotencyKey, dryRun } = message.payload;
      const { terms, expected } = asked(message.payload);
      const team: TeamRequest = {
        teamId,
        terms,
        author: {
          principalId: access.principalId,
          tokenId: tokenOf(access) ?? "",
          idempotencyKey,
          expected,
          // A right that ended, or a caller that left, while this waited.
          mayStill: () =>
            !request.signal.aborted && viewers.verifyAccess(access).ok,
        },
      };
      return reply(
        context,
        message,
        message.kind,
        (dryRun ? tried(team) : await made(team)) satisfies TeamWriteResult,
      );
    };
  function tried(team: TeamRequest): TeamWriteResult {
    const { groups, withoutGrant } = acceptedTeam(hub.tryTeam(team));
    return { applied: false, groups, withoutGrant };
  }
  async function made(request: TeamRequest): Promise<TeamWriteResult> {
    const { team } = await change(request);
    const { teamId, revision: teamRevision, status, groups, hostIds } = team;
    return {
      applied: true,
      team: { teamId, teamRevision, status, groups, hostIds },
    };
  }

  return {
    async "teams.list"(request) {
      const access = await accessOf(request);
      const message = request.message as TeamCalls["teams.list"]["request"];
      const { limit = MAX_TEAMS_PAGE, pageCursor } = message.payload;
      const from = positionIn(message.kind, access, pageCursor);
      const { shown, isAll } = fitting(
        listed(access).filter(({ teamId }) => !from || teamId > from.teamId),
        limit,
      );
      const last = shown.at(-1);
      return reply(context, message, message.kind, {
        teams: shown,
        ...nextCursor(
          message.kind,
          access,
          isAll,
          last && { teamId: last.teamId, atMs: 0, revision: 0 },
        ),
      });
    },
    async "teams.history"(request) {
      const access = await configurerOf(request);
      const message = request.message as TeamCalls["teams.history"]["request"];
      const { limit = 50, pageCursor } = message.payload;
      const from = positionIn(message.kind, access, pageCursor);
      const read = hub.teamChanges(limit + 1, from);
      const { shown, isAll } = fitting(read.map(changeOf), limit);
      const last = shown.at(-1);
      return reply(context, message, message.kind, {
        changes: shown,
        ...nextCursor(
          message.kind,
          access,
          isAll,
          last && {
            atMs: last.atMs,
            teamId: last.teamId,
            revision: last.teamRevision,
          },
        ),
      });
    },
    "teams.create": write<"teams.create">(({ groups, hostIds }) => ({
      terms: { groups, hostIds },
      expected: "none",
    })),
    "teams.replace": write<"teams.replace">(
      ({ groups, hostIds, expectedTeamRevision }) => ({
        terms: { groups, hostIds },
        expected: expectedTeamRevision,
      }),
    ),
    "teams.remove": write<"teams.remove">(({ expectedTeamRevision }) => ({
      terms: null,
      expected: expectedTeamRevision,
    })),
  };
}

type Stored = ReturnType<IdentityContext["hub"]["teamChanges"]>[number];

const termsOf = (team: Stored["team"]) =>
  team?.status === "active"
    ? { groups: team.groups, hostIds: team.hostIds }
    : null;

/** One change as the history tells it. */
function changeOf({
  teamId,
  revision,
  atMs,
  team,
  before,
}: Stored): TeamChange {
  return {
    teamId,
    teamRevision: revision,
    atMs,
    by: !team
      ? null
      : team.tokenId === undefined
        ? { administrator: team.actor }
        : { principalId: viewerName(team.actor), tokenId: team.tokenId },
    before: termsOf(before),
    after: termsOf(team),
    damaged: !team,
  };
}
