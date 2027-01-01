// Scope: every way in which a Jira claim without an agent can end: what of it
// Jig could not take back, what became of the word to the Hub, and which
// dispatcher comes next. In each case a person is told, or nothing of the claim
// stands. On the production path of a host, with a real Hub.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import { pause } from "../../packages/dispatcher/src/host/lease.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import * as F from "./hub-jira-fixture.ts";
import { status } from "./hub-jira-rules.ts";
import {
  inLanes,
  ISSUE,
  type JiraWorld,
  openJiraWorld,
  US,
} from "./hub-jira-e2e-world.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";

setDefaultTimeout(120_000);
const PERSON = {
  ...{ accountId: "person-2", accountType: "atlassian" as const },
  ...{ displayName: "person-2", active: true },
};
/** As short as can be, and ended by a stop without an error, as on a host. */
const soon = (ms: number, signal = new AbortController().signal) =>
  pause(Math.min(ms, 5), signal);

/** What Jira does not let Jig take back, or what a person has changed. */
const LEFT = {
  nothing: [],
  "the status": ["status"],
  "the assignee": ["assignee"],
  "the marker": ["marker"],
  "status and assignee": ["status", "assignee"],
  everything: ["status", "assignee", "marker"],
  "what a person took over": ["others"],
  // Jira files the status that the claim gives under "To Do".
  "a status that looks new": ["status", "filed as new"],
  "a status that looks new, with a way to it": ["filed as new", "a way to it"],
  // Jira refuses the marker of the claim itself.
  "the assignee of a claim without a marker": ["no marker", "assignee"],
  "the status of a claim without a marker": ["no marker", "status"],
} as const;
type Left = keyof typeof LEFT;
/** What becomes of the word to the Hub that a person has to look. */
const REPORT_GROUPS = {
  "an accepted report": ["taken", "taken, and the answer lost"],
  "a refusal or an interruption": ["refused for good", "interrupted by a stop"],
  "silence or an expired lease": [
    "without an answer until a stop",
    "after the lease",
  ],
} as const;
const REPORT = Object.values(REPORT_GROUPS).flat();
type Report = (typeof REPORT)[number];
const NEXT = ["the same host", "another host"] as const;
const CELLS = (Object.keys(LEFT) as Left[]).flatMap((left) =>
  REPORT.flatMap((report) => NEXT.map((next) => ({ left, report, next }))),
);

/** The workflow in which the configured status is filed under "To Do". Nothing
 * leads from it back to the first status. */
function fileAsNew({ jira }: JiraWorld, hasWay: boolean) {
  const { id, name } = status("indeterminate");
  const { statusCategory } = status("new");
  const to = { id, name, statusCategory };
  const start = { id: "21", name: "Start Progress", to, hasScreen: false };
  const all = { "1": [start], "3": hasWay ? [start] : [] };
  jira.state.transitions = all as never;
}

/** Jira's part, until `free` is called. A claim that gets no marker is refused
 * from its start, and the others once they stand. */
function hinder(
  { jira }: JiraWorld,
  left: Left,
  atMarker: () => void = () => undefined,
) {
  const parts: readonly string[] = LEFT[left];
  const { state } = jira;
  const { transitions } = state;
  if (parts.includes("status"))
    state.transitions = { ...(transitions as object), "3": [] } as never;
  const refuses = (method: string, path: string, body: unknown) => {
    if (path.endsWith("/assignee"))
      return (
        parts.includes("assignee") &&
        !JSON.stringify(body).includes(US.accountId)
      );
    if (method === "DELETE") return parts.includes("marker");
    return parts.includes("no marker") && path.endsWith("/comment");
  };
  state.beforeWrite = ({ method, rawPath, body }) => {
    if (!refuses(method, rawPath, body)) return undefined;
    if (method === "POST") atMarker();
    const said = { errorMessages: ["Not here."], errors: {} };
    return Response.json(said, { status: 403 });
  };
  if (parts.includes("others")) {
    const theirs = { assignee: PERSON, status: status("done") };
    jira.change(ISSUE, theirs, PERSON);
  }
  return () => {
    state.transitions = transitions;
    state.beforeWrite = undefined;
  };
}

type Host = ReturnType<typeof openAttempts>;

/** The Hub's part, at the moment of the word itself. Returns what lets every
 * later word through. */
function answer({ hub }: Host, report: Report, stop: AbortController) {
  const client = hub.client as {
    signed: (path: string, ...of: unknown[]) => Promise<unknown>;
  };
  const signed = client.signed.bind(client);
  client.signed = async (path, ...of) => {
    const isWord = path === "/v1/work/result";
    if (!isWord || report === "taken" || report === "refused for good")
      return await signed(path, ...of);
    if (report === "taken, and the answer lost") await signed(path, ...of);
    stop.abort("host-shutdown");
    // The stop comes while the word is on its way, or right after its failure.
    if (report === "interrupted by a stop") await sleep(30);
    throw new EnrollmentFailure("hub-unreachable", "No answer");
  };
  return () => {
    client.signed = signed;
  };
}

/** What stands of the claim, by what Jira shows. */
async function standing({ jira, shown }: JiraWorld): Promise<string[]> {
  const url = `${jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/comment`;
  const headers = { Authorization: `Bearer ${F.JIRA_TOKEN}` };
  const said = (await (await fetch(url, { headers })).json()) as {
    comments: unknown[];
  };
  const [assignee, now] = shown();
  return [
    ...(now === "In Progress" ? ["status"] : []),
    ...(assignee === US.accountId ? ["assignee"] : []),
    ...(said.comments.length > 0 ? ["marker"] : []),
  ];
}

/** The next process of a host, until it has looked at every slot. */
async function restart(host: Host) {
  const from = host.events.length;
  const end = new AbortController();
  const running = runHost(
    { ...host.ports, takeOver: host.takeOver },
    end.signal,
  );
  while (!host.events.slice(from).some(({ event }) => event === "following"))
    await Promise.race([sleep(5), running]);
  end.abort();
  await running;
}

async function endOf({ left, report, next }: (typeof CELLS)[number]) {
  await using world = await openJiraWorld();
  const change = (statement: string) => {
    using db = new Database(world.hub.config.databasePath, { readwrite: true });
    db.run(statement);
  };
  const stop = new AbortController();
  const refuse = () => {
    if (report === "refused for good")
      change("UPDATE work_order SET evidence_rev=evidence_rev+1");
  };
  const parts: readonly string[] = LEFT[left];
  const isEarly = parts.includes("no marker");
  if (parts.includes("filed as new"))
    fileAsNew(world, parts.includes("a way to it"));
  let free = isEarly ? hinder(world, left, refuse) : () => undefined;
  let isReady = isEarly;
  const host: Host = openAttempts(
    world,
    {},
    {
      canLaunch() {
        if (isReady) return true;
        isReady = true;
        free = hinder(world, left);
        world.jira.change(ISSUE, { labels: ["jig:hold"] }, PERSON);
        refuse();
        return true;
      },
    },
    soon,
  );
  const hear = answer(host, report, stop);
  await host.takeNewest(stop.signal);
  expect(isReady).toBe(true);
  hear();
  const isTold = () => world.work()?.refusalHold !== undefined;
  if (report === "after the lease") await world.lapse();
  // The first host comes back, or only the other one is there.
  if (next === "the same host" || report === "after the lease")
    await restart(host);
  const stands = await standing(world);
  await world.lapse();
  const writes = world.writes();
  if (next === "the same host") await restart(host);
  let agents = [world.agentRan()];
  if (!isTold() && stands.length > 0) {
    free();
    world.jira.change(ISSUE, { labels: ["ready-for-hub"] }, PERSON);
    const other = next === "another host" ? await world.addHost() : undefined;
    await world.offer(other?.hostId);
    const second = other
      ? openAttempts({ ...world, ...other }, {}, {}, soon)
      : host;
    await second.takeNewest();
    agents = [world.agentRan(), other?.agentRan() ?? false];
  }
  return {
    stands,
    told: isTold(),
    agent: agents.includes(true),
    lateWrites: world.writes().slice(writes.length),
  };
}

/** A claim whose marker never came leaves an assignment or a status that no later
 * claim can tell from another's (#5672), unless the word itself arrives. A write whose end
 * is unknown on a machine that stays away (#5671) needs a killed process:
 * `hub-jira-two-hosts.test.ts` has those. */
const UNTOLD: Record<(typeof NEXT)[number], readonly Report[]> = {
  "the same host": ["refused for good", "after the lease"],
  "another host": REPORT.filter((report) => !report.startsWith("taken")),
};

test.each(
  NEXT.flatMap((next) =>
    Object.entries(REPORT_GROUPS).map(
      ([group, reports]) => [next, group, reports] as const,
    ),
  ),
)(
  "however a claim without an agent ends, a person is told or nothing of it stands: %s comes next after %s",
  async (next, _group, reports: readonly Report[]) => {
    const timer = globalThis.setTimeout;
    // A stopped host gives its last word 25 seconds.
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      act: () => void,
      ms: number,
    ) => timer(act, ms === 25_000 ? 10 : ms)) as never);
    const cells = CELLS.filter(
      (cell) => cell.next === next && reports.includes(cell.report),
    );
    const silent: string[] = [];
    const met = { told: 0, free: 0 };
    try {
      await inLanes([...cells.keys()], async (at) => {
        const cell = cells[at];
        if (!cell) return;
        const { left, report } = cell;
        const { stands, told, ...rest } = await endOf(cell);
        expect({ left, report, ...rest }).toEqual({
          ...{ left, report, agent: false, lateWrites: [] },
        });
        if (told) met.told += 1;
        else if (stands.length === 0) met.free += 1;
        else silent.push(`${left}: ${report}`);
      });
    } finally {
      timers.mockRestore();
    }
    expect(silent.toSorted()).toEqual(
      ["assignee", "status"].flatMap((part) =>
        UNTOLD[next]
          .filter((report) => reports.includes(report))
          .map((report) => `the ${part} of a claim without a marker: ${report}`)
          .toSorted(),
      ),
    );
    // Each of the two reports has two free endings: Jira refused nothing,
    // or a person took over.
    expect(met.free).toBe(4);
    // The remaining nine endings per report are told or silent.
    expect(met.told).toBe(18 - silent.length);
  },
);
