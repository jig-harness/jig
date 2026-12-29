// Scope: setting up teams with an agent's token: read the teams, create,
// replace or remove one, try each of these without effect, and read the
// earlier changes. A team names group values of the company's provider and
// shared machines, and never a person, a repository or a capability: the
// messages have no field for one. Outside the frozen Hub 1.0 contract, so an
// older Hub answers 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  boundedString,
  bool,
  closed,
  described,
  either,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  type ShapeReader,
  text,
} from "./rolling-upgrade/shape.ts";

export const TEAMS_PATH = "/feed/teams";
export const TEAMS_LIST_PATH = "/feed/teams/list";
export const TEAMS_REMOVE_PATH = "/feed/teams/remove";
export const TEAMS_HISTORY_PATH = "/feed/teams/history";
export const MAX_TEAMS = 200;
export const MAX_TEAM_GROUPS = 20;
export const MAX_TEAM_HOSTS = 200;
/** The most writes of teams that one person's tokens make in an hour. */
export const MAX_TEAM_WRITES_PER_HOUR = 60;
export const MAX_TEAMS_PAGE = 200;
export const MAX_TEAMS_REPLY_BYTES = 1_048_576;
export const TEAM_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_GROUP = 256;

const id = text(IDENTIFIER_PATTERN);
const teamId = text(TEAM_NAME);

/** A group value as the provider sends it. */
export const isTeamGroup = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value.length <= MAX_GROUP &&
  value.isWellFormed();
const group = described<string>(
  (value, at) => (isTeamGroup(value) ? { ok: true, value } : { ok: false, at }),
  () => ({ type: "string", minLength: 1, maxLength: MAX_GROUP }),
);

/** What a team is: all of it, for a create as for a replace. */
const TERMS = {
  groups: listOf(group, 1, MAX_TEAM_GROUPS),
  hostIds: listOf(id, 0, MAX_TEAM_HOSTS),
};
const WRITE = { teamId, idempotencyKey: id };
const REPLACED = { expectedTeamRevision: safeInt(1) };
/** With `dryRun`, the Hub makes every check and stores nothing. */
const TRIAL = { dryRun: bool };

/** Terms as they are stored, whatever limits they were stored under. */
const STORED = {
  groups: listOf(boundedString(1, MAX_GROUP), 0, MAX_TEAM_HOSTS),
  hostIds: listOf(boundedString(1, MAX_GROUP), 0, MAX_TEAM_HOSTS),
};
const NAMED = { teamId: boundedString(1, MAX_GROUP), teamRevision: safeInt(1) };
const hosts = listOf(boundedString(1, MAX_GROUP), 0, 2 * MAX_TEAM_HOSTS);

const RESULT = either(
  closed({
    applied: literal(true),
    /** The team as this write left it. A removed one has nothing. */
    team: closed({
      ...NAMED,
      status: oneOf(["active", "removed"]),
      ...STORED,
    }),
  }),
  closed({
    applied: literal(false),
    /** The groups that gain or lose a machine, counting every team. */
    groups: listOf(
      closed({
        group: boundedString(1, MAX_GROUP),
        gains: hosts,
        loses: hosts,
      }),
      0,
      2 * MAX_TEAM_HOSTS,
    ),
    /** The team's groups that show nobody anything: no entry of the settings
     * names them, is `team-scoped` and reads machines. */
    withoutGrant: listOf(boundedString(1, MAX_GROUP), 0, MAX_TEAM_GROUPS),
  }),
);
export type TeamWriteResult = ReadShape<typeof RESULT>;

const PAGE_ASKED = {
  limit: safeInt(1, MAX_TEAMS_PAGE),
  pageCursor: boundedString(1, 4_096),
};
const NEXT = { nextCursor: nullable(boundedString(1, 4_096)) };

const LISTED = either(
  /** What a member reads. */
  closed({ teamId: NAMED.teamId, hostIds: STORED.hostIds }),
  closed({ ...NAMED, status: literal("active"), ...STORED }),
  /** Its stored record does not read, so it shows its machines to nobody. */
  closed({ ...NAMED, status: literal("damaged") }),
);
export type ListedTeam = ReadShape<typeof LISTED>;

const CHANGE = closed({
  ...NAMED,
  atMs: safeInt(0),
  /** Null when the record does not read. */
  by: nullable(
    either(
      closed({
        principalId: boundedString(1, 512),
        tokenId: boundedString(1, 128),
      }),
      /** Somebody on the Hub's own server, by the name of their account. */
      closed({ administrator: boundedString(1, 512) }),
    ),
  ),
  /** Null when there was no team, or its record does not read. */
  before: nullable(closed(STORED)),
  /** Null when the team was removed, or its record does not read. */
  after: nullable(closed(STORED)),
  damaged: bool,
});
export type TeamChange = ReadShape<typeof CHANGE>;

interface Call<Name extends string, Method extends string> {
  readonly name: Name;
  readonly method: Method;
  readonly path: string;
  readonly idempotencyClass: "read-idempotent" | "keyed-replay";
  readonly capabilities: readonly (
    | "teams.configure"
    | "fleet.read"
    | "health.read"
  )[];
}

/** One call, served to tokens on `feed` and to nothing else. */
function call<
  const Name extends string,
  const Method extends string,
  Asked,
  Answer,
>(
  { name, method, path, idempotencyClass, capabilities }: Call<Name, Method>,
  asked: ShapeReader<Asked>,
  answer: ShapeReader<Answer>,
) {
  const request = closed({
    kind: literal(name),
    v: literal(1),
    id,
    payload: asked,
  });
  const reply = closed({
    kind: literal(name),
    v: literal(1),
    id,
    replyTo: id,
    payload: answer,
  });
  return {
    name,
    opIds: [],
    endpoints: [{ method, path, listener: "feed", direction: "client-to-hub" }],
    version: 1,
    idempotencyClass,
    capabilities,
    request: {
      kind: name,
      check: (value: unknown): value is ReadShape<typeof request> =>
        request(value, name).ok,
      schema: request.schema,
    },
    replies: [
      {
        kind: name,
        check: (value: unknown): value is ReadShape<typeof reply> =>
          reply(value, name).ok,
        schema: reply.schema,
      },
    ],
    deliveries: [],
  } as const satisfies RouteBinding;
}

const writes = {
  idempotencyClass: "keyed-replay",
  capabilities: ["teams.configure"],
} as const;

export const TEAM_ROUTES = {
  "teams.list": call(
    {
      name: "teams.list",
      method: "POST",
      path: TEAMS_LIST_PATH,
      idempotencyClass: "read-idempotent",
      capabilities: ["fleet.read", "health.read"],
    },
    closed({}, PAGE_ASKED),
    closed({ teams: listOf(LISTED, 0, MAX_TEAMS_PAGE), ...NEXT }),
  ),
  "teams.history": call(
    {
      name: "teams.history",
      method: "POST",
      path: TEAMS_HISTORY_PATH,
      idempotencyClass: "read-idempotent",
      capabilities: ["teams.configure"],
    },
    closed({}, PAGE_ASKED),
    /** The newest change first. */
    closed({ changes: listOf(CHANGE, 0, MAX_TEAMS_PAGE), ...NEXT }),
  ),
  "teams.create": call(
    { name: "teams.create", method: "POST", path: TEAMS_PATH, ...writes },
    closed({ ...WRITE, ...TERMS }, TRIAL),
    RESULT,
  ),
  "teams.replace": call(
    { name: "teams.replace", method: "PUT", path: TEAMS_PATH, ...writes },
    closed({ ...WRITE, ...REPLACED, ...TERMS }, TRIAL),
    RESULT,
  ),
  "teams.remove": call(
    {
      name: "teams.remove",
      method: "POST",
      path: TEAMS_REMOVE_PATH,
      ...writes,
    },
    closed({ ...WRITE, ...REPLACED }, TRIAL),
    RESULT,
  ),
} as const;

type Checked<M> = M extends { check: (value: unknown) => value is infer T }
  ? T
  : never;
/** The messages of each call. */
export type TeamCalls = {
  [Name in keyof typeof TEAM_ROUTES]: {
    request: Checked<(typeof TEAM_ROUTES)[Name]["request"]>;
    reply: Checked<(typeof TEAM_ROUTES)[Name]["replies"][0]>;
  };
};
