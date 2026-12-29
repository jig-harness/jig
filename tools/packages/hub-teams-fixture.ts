// Scope: a whole Hub with two shared machines, a team for each, and people of a
// company's identity provider who are in one team, in both or in none. Both
// machines work for both repositories, and everybody here reads both, so only
// the team decides which machine somebody sees.
import { strict as assert } from "node:assert";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import { PATCH } from "./hub-effects-fixture.ts";
import { waitsItOut } from "../../packages/dispatcher/src/enrollment/join.ts";
import type { Scratch, TestHub } from "./hub-enrollment-fixture.ts";
import { oidcSettings, signedIn } from "./hub-oidc-fixture.ts";
import { claimItem, enrollHost } from "./hub-viewer-inbox-fixture.ts";
import {
  messageFor,
  type Route,
  ROUTES,
  wayOf,
} from "./hub-viewer-questions.ts";
import { bearer, browser, issue, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  MINUTE,
  openWork,
  storeWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

const BOTH = [WIDGETS.repoId, SECRETS.repoId];
export const RIGHTS = [
  "work.read",
  "work.operate",
  "health.read",
  "fleet.read",
] as const;
/** What the people of one team's group may do in both repositories. */
export const teamGroup = (
  group: string,
  changed: Partial<GroupGrant> = {},
): GroupGrant => ({
  group,
  repositories: BOTH,
  capabilities: RIGHTS,
  fleetScope: "team-scoped",
  ...changed,
});
export const NORTH = teamGroup("north-people");
export const SOUTH = teamGroup("south-people");
/** A group that no team names. */
const GUESTS = teamGroup("guests");
export const ADMINS = teamGroup("admins", { fleetScope: "all" });

export const LABELS = { north: "Northern bench", south: "Southern bench" };
export type Side = keyof typeof LABELS;
export const SIDES = ["north", "south"] as const;
/** The first work of each machine waits for approval there. */
export const WAITING = { north: ISSUE, south: HIDDEN } as const;
/** Its second work, for the other repository, still runs. */
const RUNNING = {
  north: `issue:${FORGE}:${SECRETS.repositoryId}:41`,
  south: `issue:${FORGE}:${WIDGETS.repositoryId}:42`,
} as const;
/** A third work, which each machine is offered and passes over. */
const OFFERED = {
  north: `issue:${FORGE}:${WIDGETS.repositoryId}:43`,
  south: `issue:${FORGE}:${SECRETS.repositoryId}:44`,
} as const;
/** The account and the runner of each machine, which no source names. */
export const NAMED = {
  north: { account: "Cedar", runner: "birch" },
  south: { account: "Maple", runner: "aspen" },
} as const;
const repositoryIn = (workId: string) => workId.split(":")[2] ?? "";
const APPROVAL = "0123456789abcdef01234567";

/** A row of a team that is stored as `whole` and no longer reads. The last one
 * lost only the brackets of a list, so its text holds parts of the group. */
export const DAMAGE: Readonly<
  Record<string, (whole: Readonly<Record<string, unknown>>) => string>
> = {
  cut: (whole) => JSON.stringify(whole).slice(0, 40),
  "of a later version": (whole) => JSON.stringify({ ...whole, version: 2 }),
  "without its status": ({ status: _, ...rest }) => JSON.stringify(rest),
  "with an unknown status": (whole) =>
    JSON.stringify({ ...whole, status: "suspended" }),
  "without its name": ({ teamId: _, ...rest }) => JSON.stringify(rest),
  "without groups": ({ groups: _, ...rest }) => JSON.stringify(rest),
  "with groups that are no texts": (whole) =>
    JSON.stringify({ ...whole, groups: [null, 7] }),
  "with an object for the groups": (whole) =>
    JSON.stringify({ ...whole, groups: { 0: "guests" } }),
  "without machines": ({ hostIds: _, ...rest }) => JSON.stringify(rest),
  "with one text for the machines": (whole) =>
    JSON.stringify({ ...whole, hostIds: String(whole.hostIds) }),
  "with one text for the groups": (whole) =>
    JSON.stringify({ ...whole, groups: String(whole.groups) }),
};

/** Send again what the Hub takes once, while a busy disk makes it too slow to
 * answer. */
async function untilAnswered(send: () => Promise<unknown>) {
  const until = performance.now() + 30_000;
  for (;;) {
    try {
      return await send();
    } catch (error) {
      if (!waitsItOut(error) || performance.now() >= until) throw error;
      await Bun.sleep(250);
    }
  }
}

type Options = NonNullable<Parameters<typeof openWork>[1]>;
type Machine = Awaited<ReturnType<typeof enrollHost>>;

export async function openTeams(
  scratch: Scratch,
  {
    grants = [NORTH, SOUTH, GUESTS, ADMINS],
    ...more
  }: Omit<Options, "oidc"> & { readonly grants?: GroupGrant[] } = {},
) {
  const { settings, oidc } = oidcSettings(...grants);
  const hub = await openWork(scratch, { ...more, oidc });
  const machines: Record<Side, Machine> = {
    north: await enrollHost(hub, scratch, BOTH, "north"),
    south: await enrollHost(hub, scratch, BOTH, "south"),
  };
  const ids = { north: machines.north.hostId, south: machines.south.hostId };
  const now = scratch.clock.now();
  for (const side of SIDES) {
    await hub.admin.renameHost(ids[side], LABELS[side]);
    await keepIssue(hub, RUNNING[side], now - MINUTE);
  }
  const setTeam = (
    teamId: string,
    groups: readonly string[],
    sides: readonly Side[],
  ) =>
    hub.admin.setTeam({
      teamId,
      groups,
      hostIds: sides.map((side) => ids[side]),
      actor: "operator",
    });
  await setTeam("north", [NORTH.group], ["north"]);
  await setTeam("south", [SOUTH.group], ["south"]);
  await hub.admin.allowViewer({
    ...terms,
    repositories: BOTH,
    capabilities: RIGHTS,
  });
  let leases = 0;
  async function claim(side: Side, workId: string) {
    const n = ++leases;
    const leaseId = String(n).repeat(32);
    const { attempt } = await claimItem(
      hub,
      scratch,
      machines[side],
      workId,
      `offer-${n}`,
      leaseId,
      1,
      `topic-${n}`,
      repositoryIn(workId),
    );
    return { attempt, leaseId };
  }
  /** Its agent was started on the machine's named runner and account. */
  let launches = 0;
  function nameLaunch(
    side: Side,
    workId: string,
    attempt: number,
    { account, runner }: Record<"account" | "runner", string> = NAMED[side],
  ) {
    const id = `launch-${++launches}`;
    const now = scratch.clock.now() + launches;
    storeWork(hub, (db) =>
      db.run(
        "INSERT INTO effect VALUES ('work',?,?,?,?,'launch',?,'digest',?,'settled',?,?)",
        [
          id,
          workId,
          attempt,
          id.padEnd(32, "0"),
          JSON.stringify({
            workflow: "pickup",
            model: "sample-model",
            route: { account, runner },
            runnerChoice: `Chose ${runner} for pickup by list order.`,
          }),
          now,
          JSON.stringify({ startedAtMs: now }),
          now,
        ],
      ),
    );
  }
  return {
    hub,
    settings,
    ids,
    machines,
    setTeam,
    /** One machine's first work ends in a proposal that waits for approval. */
    async propose(side: Side) {
      const workId = WAITING[side];
      const { attempt, leaseId } = await claim(side, workId);
      const completedAtMs = scratch.clock.now();
      await untilAnswered(() =>
        machines[side].report({
          idempotencyKey: `proposal-${side}`,
          workId,
          attempt,
          leaseId,
          resultKind: "proposal",
          outcome: "proposed",
          evidenceRevision: 1,
          completedAtMs,
          patchDigest: PATCH,
          approvalId: APPROVAL,
        }),
      );
    },
    /** The first work, whose end its host words with both names. */
    async failing(side: Side) {
      const workId = WAITING[side];
      const { attempt, leaseId } = await claim(side, workId);
      nameLaunch(side, workId, attempt);
      // It was launched once more, under names that its host does not tell of.
      nameLaunch(side, workId, attempt, { account: "Later", runner: "later" });
      const { account, runner } = NAMED[side];
      return () =>
        untilAnswered(() =>
          machines[side].report({
            idempotencyKey: `failed-${side}`,
            workId,
            attempt,
            leaseId,
            resultKind: "terminal",
            outcome: "failed",
            evidenceRevision: 1,
            completedAtMs: scratch.clock.now(),
            summary: `outside-scope: account ${account} of ${runner} may not write`,
          }),
        );
    },
    /** The second work runs under both names, and a third is offered to a
     * machine whose last word names what it passes over. */
    async naming(side: Side) {
      const { attempt } = await claim(side, RUNNING[side]);
      nameLaunch(side, RUNNING[side], attempt);
      const { account, runner } = NAMED[side];
      const workId = OFFERED[side];
      const { hostId, boot } = machines[side];
      const now = scratch.clock.now();
      await keepIssue(hub, workId, now - MINUTE);
      storeWork(hub, (db) => {
        db.run(
          "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,NULL,2,'{}')",
          [workId],
        );
        db.run(
          "INSERT INTO offer VALUES ('work',?,?,?,?,1,1,'pending',?,'{}')",
          [`named-${side}`, hostId, boot, workId, now + 5 * MINUTE],
        );
      });
      const untilMs = now + 4 * MINUTE;
      const reported = await hub.hub.recordHostStatus(
        { hostId, boot, grantRevision: 1, nowMs: now },
        {
          kind: "host.status",
          v: 1,
          id: `named-${side}`,
          payload: {
            hostSampleSeq: 1,
            sampledAtMs: now,
            totalSlots: 2,
            availableSlots: 1,
            activeAttempts: 1,
            degraded: true,
            accountBudgets: [
              {
                name: account,
                provider: "openai",
                shared: false,
                readAtMs: now,
                limitUntilMs: untilMs,
                windows: [],
              },
            ],
            quotaBlockedUntilMs: untilMs,
            runnerToolHolds: [
              { scope: "selected", name: runner, retryAtMs: untilMs },
            ],
            accountWalls: [
              { provider: runner, state: "exhausted", resetsAtMs: untilMs },
            ],
            unplacedWork: [
              {
                workId,
                reason: `No agent is available for pickup because ${runner} has no free slot, ${account} waits.`,
              },
            ],
          },
        },
      );
      assert(reported.ok, JSON.stringify(reported));
    },
    /** Write another body into the stored row of a team. */
    damage(teamId: string, how: keyof typeof DAMAGE) {
      storeWork(hub, (db) => {
        const newest = `family='team' AND entity='${teamId}' AND revision=
          (SELECT max(revision) FROM event_record WHERE family='team' AND entity='${teamId}')`;
        const row = db
          .query<{ body: string }, []>(
            `SELECT body FROM event_record WHERE ${newest}`,
          )
          .get();
        const body = DAMAGE[how]?.(JSON.parse(row?.body ?? ""));
        assert(body);
        db.run(`UPDATE event_record SET body='${body}' WHERE ${newest}`);
      });
    },
    run: (side: Side) => claim(side, RUNNING[side]),
    namedWork: SIDES.flatMap((side) => [RUNNING[side], OFFERED[side]]),
    [Symbol.asyncDispose]: () => hub[Symbol.asyncDispose](),
  };
}

/** A person who signed in, or the front's own viewer when no group is given,
 * who sends any message in each way that opens to them. */
export async function everyWay(
  hub: TestHub,
  sub: string,
  groups?: readonly string[],
  rights: readonly string[] = RIGHTS,
) {
  const session = groups && (await signedIn(hub, sub, groups));
  const own = session ? session.write : await browser(hub);
  const listener = session ? "auth" : "feed";
  const token = async (tokenClass: string) => {
    const response = await fetch(
      `${hub.listeners[listener]?.origin}/feed/tokens/issue`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...own },
        body: JSON.stringify(
          issue(tokenClass, { tokenClass, capabilities: rights }),
        ),
      },
    );
    assert.equal(response.status, 200);
    const { payload } = (await response.json()) as {
      payload: { token: string };
    };
    return bearer(payload.token);
  };
  const headers: Readonly<Record<string, Record<string, string>>> = {
    [`${listener} browser`]: own,
    "feed cli": await token("human-cli"),
    "feed mcp": await token("human-mcp"),
  };
  const routes = ROUTES.filter((at) => headers[wayOf(at)]);
  async function send(at: Route, payload: object) {
    const hasBody = at.method !== "GET";
    const response = await fetch(
      `${hub.listeners[at.listener]?.origin}${at.path}`,
      {
        method: at.method,
        headers: {
          "Content-Type": "application/json",
          "X-Jig-Work-Ran-On": "1",
          "X-Jig-Shown-Occurrence": "1",
          "X-Jig-Work-Run-Facts": "1",
          "X-Jig-Work-Attempt-Contact": "1",
          "X-Jig-Attempt-Decline": "1",
          ...headers[wayOf(at)],
        },
        ...(hasBody ? { body: JSON.stringify(messageFor(at, payload)) } : {}),
      },
    );
    return { status: response.status, body: await response.text() };
  }
  /** Where the person has read the changes to, in each way. */
  async function cursors() {
    const read: Record<string, string> = {};
    for (const at of routes)
      if (at.route.name === "viewer.snapshot") {
        const { body } = await send(at, { views: ["work"] });
        const cursor = /"cursor\\?":\\?"([^"\\]+)/.exec(body)?.[1];
        assert(cursor, body);
        read[wayOf(at)] = cursor;
      }
    return read;
  }
  return { session, routes, send, cursors };
}
