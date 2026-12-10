/** The hub's copy of a Linear queue: its rows inventory, the rows following their issues, the teams read and a host's read of them. */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { outboundFailure } from "../../../shared/outbound/failure.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import type { Authorized } from "../../core/host-operations.ts";
import type {
  OutboundAnswer,
  OutboundOutcome,
  OutboundRequest,
} from "../../core/outbound.ts";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import {
  issueTarget,
  readWorldTargets,
  ROW_FACT,
  type TargetWrite,
  writeWorld,
} from "../../core/world-operations.ts";
import { worldReader } from "../../core/world-reader.ts";
import { MARKED_JOB, markedHandler } from "../../core/world-marked.ts";
import {
  QUEUE_ROWS_CAP,
  refreshLinearTeams,
  stepRowsInventory,
} from "../../core/world-rows.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const START = 1_800_000_000_000;
const iso = (at: number) => new Date(at).toISOString();
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const conn = (
  nodes: unknown[],
  more = false,
  endCursor: string | null = null,
) => ({
  pageInfo: { hasNextPage: more, endCursor },
  nodes,
});

interface Shape {
  state?: string;
  type?: string;
  assignee?: string | null;
  createdAt?: number;
  updatedAt?: number;
  blockedBy?: { key: string; type: string }[];
  parent?: string | null;
}

/** The value of a held answer's fact `name`; undefined when it holds none. */
function factOf(
  answer:
    | { facts: Record<string, { value: unknown } | undefined> }
    | null
    | undefined,
  name: string,
): unknown {
  return answer?.facts[name]?.value;
}

function node(n: number, shape: Shape = {}): Record<string, unknown> {
  const {
    state = "Todo",
    type = "unstarted",
    createdAt = START - n * 1000,
    updatedAt = START - 1,
    blockedBy = [],
  } = shape;
  const assignee =
    shape.assignee === null
      ? null
      : { id: shape.assignee ?? "u1", name: shape.assignee ?? "u1" };
  return {
    id: uuid(n),
    identifier: `ENG-${n}`,
    title: `ENG-${n}`,
    url: null,
    priority: 2,
    estimate: null,
    createdAt: iso(createdAt),
    updatedAt: iso(updatedAt),
    archivedAt: null,
    state: { id: `s-${state}`, name: state, type },
    assignee,
    team: { key: "ENG" },
    labels: conn([]),
    allChildren: { nodes: [] },
    children: conn([]),
    relations: conn([]),
    inverseRelations: conn(
      blockedBy.map(({ key, type }) => ({
        type: "blocks",
        issue: { identifier: key, state: { type } },
      })),
    ),
    parent:
      shape.parent == null
        ? null
        : {
            identifier: shape.parent,
            title: shape.parent,
            description: "",
            parent: null,
          },
  };
}

const STATES = { Todo: "unstarted", Doing: "started", Done: "completed" };

type Answer = (
  operation: string,
  variables: Record<string, unknown>,
) => OutboundOutcome<OutboundAnswer>;

const body = (value: unknown): OutboundOutcome<OutboundAnswer> =>
  ok({ status: 200, body: value, notModified: false });

function fixture(answer: Answer, served = ["ENG"]) {
  const sqlite = openHubSqlite(":memory:");
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  const base = fakePorts(START);
  const calls: string[] = [];
  const ports = {
    ...base,
    storage: createStorage(sqlite.value.db, sqlite.value),
  };
  const outbound = {
    call: async (_context: UnitContext, request: OutboundRequest) => {
      const { query, variables } = request.body as {
        query: string;
        variables: Record<string, unknown>;
      };
      const operation = /query (\w+)/.exec(query)?.[1] ?? "";
      calls.push(operation);
      return answer(operation, variables);
    },
  };
  const reader = worldReader({ clock: base.clock, outbound }, served);
  const context = (): UnitContext => ({
    unit: "test",
    signal: new AbortController().signal,
    deadlineAt: base.clock.now() + 60_000,
  });
  const inventory = async () => {
    for (let step = 0; step < 50; step++) {
      const page = await stepRowsInventory(
        ports,
        reader,
        context(),
        "ENG",
        base.clock.now(),
      );
      if (!page.ok || page.value.done) return page;
    }
    throw new Error("the rows inventory did not finish");
  };
  const hostRead = hostWorldReader(ports, reader, undefined, served);
  const read = async (
    target: Record<string, unknown>,
    queues = ["linear:eng"],
  ) => {
    const answered = await hostRead(context(), host(queues), {
      targets: [target],
      notOlderThan: 0,
    });
    if (!answered.ok) throw new Error(answered.failure.reason);
    return {
      status: answered.value.status,
      body: JSON.parse(answered.value.body) as {
        targets: Array<{
          confirmedAt: number | null;
          facts: Record<string, { value: unknown }>;
        } | null>;
      },
    };
  };
  const put = (writes: TargetWrite[], at: number | null = null) =>
    ports.storage.run(context(), DIRECTORY_PARTITION, writeWorld, {
      writes,
      applied: [],
      now: base.clock.now(),
      read: at === null ? null : { at, swept: false },
    });
  const held = async (target: string) => {
    const read = await ports.storage.run(
      context(),
      DIRECTORY_PARTITION,
      readWorldTargets,
      { targets: [target] },
    );
    if (!read.ok) throw new Error(read.failure.reason);
    return read.value[0];
  };
  return {
    ports,
    base,
    calls,
    reader,
    context,
    inventory,
    read,
    put,
    held,
    close: () => sqlite.value.close(),
  };
}

function host(queues: string[]): Authorized {
  return {
    host: "a",
    request: {
      name: "a",
      user: "example",
      machineId: "a",
      publicKey: "test",
      releaseAt: 0,
      version: "0.0.0",
      repositories: [],
      queues,
    },
    scope: { repositories: [], queues },
    kind: "host",
    nextExpiresAt: null,
    revokedAt: null,
    enrolledAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

const rowsOf =
  (issues: Record<string, unknown>[], size = 2): Answer =>
  (operation, variables) => {
    if (operation === "HubWorldStates")
      return body({
        workflowStates: conn(
          Object.entries(STATES).map(([name, type]) => ({ name, type })),
        ),
      });
    if (operation === "HubWorldRows") {
      const from = Number(variables.after ?? 0);
      const more = from + size < issues.length;
      return body({
        issues: conn(
          issues.slice(from, from + size),
          more,
          more ? String(from + size) : null,
        ),
      });
    }
    if (operation === "HubWorldIssue")
      return body({
        issue: issues.find((issue) => issue.id === variables.id) ?? null,
      });
    throw new Error(`unexpected ${operation}`);
  };

const queueRows = (assignees = ["u1"], states = ["Todo", "Doing"]) => ({
  kind: "queue-rows",
  queue: "ENG",
  assignees,
  states,
});

test("the teams the application sees are kept whole, and as unknown past their page cap or after a failed read", async () => {
  let teams: Answer = (_operation, variables) =>
    body({
      teams:
        variables.after == null
          ? conn([{ id: "t-b" }], true, "c1")
          : conn([{ id: "t-a" }]),
    });
  const world = fixture((operation, variables) => teams(operation, variables));
  try {
    expect(
      await refreshLinearTeams(world.ports, world.reader, world.context()),
    ).toEqual(ok(undefined));
    const whole = await world.read({ kind: "teams" });
    expect(whole.body.targets[0]?.confirmedAt).toBe(START);
    expect(whole.body.targets[0]?.facts.teams?.value).toEqual(["t-a", "t-b"]);
    expect(whole.body.targets[0]?.facts.served?.value).toEqual(["ENG"]);

    teams = () => body({ teams: conn([{ id: "t-a" }], true, "again") });
    world.base.advance(1000);
    await refreshLinearTeams(world.ports, world.reader, world.context());
    expect(
      (await world.read({ kind: "teams" })).body.targets[0]?.facts.teams?.value,
    ).toBeNull();

    teams = () => ({
      ok: false,
      failure: outboundFailure("unreachable", "down"),
    });
    world.base.advance(1000);
    await world.put(
      [
        {
          target: "linear-teams",
          kind: "linear",
          facts: [{ fact: "teams", value: ["t-a"], version: START + 1500 }],
        },
      ],
      START + 1500,
    );
    const failed = await refreshLinearTeams(
      world.ports,
      world.reader,
      world.context(),
    );
    expect(failed.ok).toBe(false);
    expect(
      (await world.read({ kind: "teams" })).body.targets[0]?.facts.teams?.value,
    ).toBeNull();
  } finally {
    world.close();
  }
});

test("a complete rows inventory keeps each open issue's row newest first and clears the rows it did not see", async () => {
  const issues = [
    node(1),
    node(2, { state: "Doing", type: "started" }),
    node(3, { assignee: "u2" }),
    node(4, {
      assignee: "u3",
      blockedBy: [{ key: "OPS-1", type: "unstarted" }],
    }),
  ];
  const world = fixture(rowsOf(issues));
  try {
    // An issue the copy holds a row of that is no longer open.
    await world.put(
      [
        {
          target: issueTarget(uuid(9)),
          kind: "linear",
          placement: { scope: "ENG", departed: false, version: START - 5000 },
          facts: [
            {
              fact: "issue",
              value: { identifier: "ENG-9" },
              version: START - 5000,
            },
            {
              fact: ROW_FACT,
              value: { identifier: "ENG-9" },
              version: START - 5000,
            },
          ],
        },
      ],
      START - 5000,
    );
    world.base.advance(1000);
    expect(await world.inventory()).toEqual(ok({ done: true }));
    expect(world.calls.filter((call) => call === "HubWorldRows")).toHaveLength(
      2,
    );
    expect(
      (await world.held(issueTarget(uuid(9))))?.facts[ROW_FACT]?.value,
    ).toBeNull();
    const answer = (await world.read(queueRows())).body.targets[0];
    expect(answer?.confirmedAt).toBe(START + 1000);
    const rows = factOf(answer, "rows") as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.identifier)).toEqual(["ENG-1", "ENG-2"]);
    expect(rows[0]).not.toHaveProperty("id");
    expect(rows[0]).not.toHaveProperty("team");
    expect(factOf(answer, "behind")).toBe(false);
    expect(factOf(answer, "capped")).toBe(false);
    expect(factOf(answer, "closedStates")).toEqual([]);
    expect(factOf(answer, "foreign")).toBe(false);
    const crossing = (await world.read(queueRows(["u3"], ["Todo"]))).body
      .targets[0];
    expect(factOf(crossing, "foreign")).toBe(true);
    // No content of a team outside the host's scope leaves the hub.
    expect(factOf(crossing, "rows")).toEqual([]);
    const other = (await world.read(queueRows(["u2"], ["Todo"]))).body
      .targets[0];
    expect(
      ((factOf(other, "rows") ?? []) as Array<{ identifier: string }>).map(
        (row) => row.identifier,
      ),
    ).toEqual(["ENG-3"]);
    // The next hour's inventory leaves a row it cleared at its issue's version alone.
    const cleared = (await world.held(issueTarget(uuid(9))))?.facts[ROW_FACT];
    world.base.advance(60 * 60_000);
    expect(await world.inventory()).toEqual(ok({ done: true }));
    expect((await world.held(issueTarget(uuid(9))))?.facts[ROW_FACT]).toEqual(
      cleared,
    );
    const closed = (await world.read(queueRows(["u1"], ["Todo", "Done"]))).body
      .targets[0];
    expect(factOf(closed, "closedStates")).toEqual(["Done"]);
  } finally {
    world.close();
  }
});

test("a rows inventory past its page cap, or whose page fails, confirms nothing", async () => {
  const endless: Answer = (operation, variables) =>
    operation === "HubWorldRows"
      ? body({
          issues: conn(
            [node(Number(variables.after ?? 0) + 1)],
            true,
            String(Number(variables.after ?? 0) + 1),
          ),
        })
      : rowsOf([])(operation, variables);
  const capped = fixture(endless);
  try {
    const result = await capped.inventory();
    expect(result.ok ? null : result.failure.code).toBe("too-costly");
    expect(
      (await capped.read(queueRows())).body.targets[0]?.confirmedAt,
    ).toBeNull();
  } finally {
    capped.close();
  }
  const failing = fixture((operation, variables) =>
    operation === "HubWorldRows" && variables.after != null
      ? { ok: false, failure: outboundFailure("server-fault", "boom") }
      : rowsOf([node(1), node(2), node(3)])(operation, variables),
  );
  try {
    const result = await failing.inventory();
    expect(result.ok ? null : result.failure.code).toBe("server-fault");
    expect(
      (await failing.read(queueRows())).body.targets[0]?.confirmedAt,
    ).toBeNull();
  } finally {
    failing.close();
  }
});

test("a delivery shows the queue behind until the issue's read refreshes its row and the rows that carry it", async () => {
  const blocker = node(1);
  const blocked = node(2, { blockedBy: [{ key: "ENG-1", type: "unstarted" }] });
  const issues = [blocker, blocked];
  const world = fixture(rowsOf(issues));
  try {
    expect(await world.inventory()).toEqual(ok({ done: true }));
    expect(
      factOf((await world.read(queueRows())).body.targets[0], "behind"),
    ).toBe(false);

    // The blocker is completed: its delivery brings its facts and marks it.
    world.base.advance(60_000);
    const done = START + 60_000;
    Object.assign(blocker, {
      updatedAt: iso(done),
      state: { id: "s-Done", name: "Done", type: "completed" },
    });
    Object.assign(blocked, {
      inverseRelations: conn([
        {
          type: "blocks",
          issue: { identifier: "ENG-1", state: { type: "completed" } },
        },
      ]),
    });
    await world.put([
      {
        target: issueTarget(uuid(1)),
        kind: "linear",
        placement: { scope: "ENG", departed: false, version: done },
        facts: [
          {
            fact: "issue",
            value: { identifier: "ENG-1", id: uuid(1) },
            version: done,
          },
        ],
        mark: true,
      },
    ]);
    expect(
      factOf((await world.read(queueRows())).body.targets[0], "behind"),
    ).toBe(true);

    // The marked read clears its row and marks the row that names it.
    const marked = markedHandler(world.ports, world.reader, () => ok([]));
    const run = () =>
      marked(world.context(), {
        job: MARKED_JOB,
        dueAt: world.base.clock.now(),
      });
    world.base.advance(11_000);
    expect(await run()).toEqual(ok(undefined));
    expect(
      (await world.held(issueTarget(uuid(1))))?.facts[ROW_FACT]?.value,
    ).toBeNull();
    const pending = (await world.read(queueRows())).body.targets[0];
    expect(factOf(pending, "behind")).toBe(true);
    expect(
      ((factOf(pending, "rows") ?? []) as Array<{ identifier: string }>).map(
        (row) => row.identifier,
      ),
    ).toEqual(["ENG-2"]);

    // The dependent's own read takes the blocker's new state.
    world.base.advance(11_000);
    expect(await run()).toEqual(ok(undefined));
    const current = (await world.read(queueRows())).body.targets[0];
    expect(factOf(current, "behind")).toBe(false);
    const [row] = (factOf(current, "rows") ?? []) as Array<{
      inverseRelations: {
        nodes: Array<{ issue: { state: { type: string } } }>;
      };
    }>;
    expect(row?.inverseRelations.nodes[0]?.issue.state.type).toBe("completed");
  } finally {
    world.close();
  }
});

test("a selection past the cap is answered as capped", async () => {
  const world = fixture(rowsOf([]));
  try {
    const writes: TargetWrite[] = Array.from(
      { length: QUEUE_ROWS_CAP + 1 },
      (_, i) => {
        const {
          id: _id,
          team: _team,
          archivedAt: _archived,
          ...row
        } = node(i + 1);
        return {
          target: issueTarget(uuid(i + 1)),
          kind: "linear",
          placement: { scope: "ENG", departed: false, version: START - 1 },
          facts: [
            {
              fact: "issue",
              value: { identifier: `ENG-${i + 1}` },
              version: START - 1,
            },
            { fact: ROW_FACT, value: row as never, version: START - 1 },
          ],
        };
      },
    );
    for (let at = 0; at < writes.length; at += 100)
      await world.put(writes.slice(at, at + 100), START - 1);
    const answer = (await world.read(queueRows())).body.targets[0];
    expect(factOf(answer, "capped")).toBe(true);
    // A capped answer carries no rows: the host reads that queue itself.
    expect(factOf(answer, "rows")).toEqual([]);
  } finally {
    world.close();
  }
});

test("a queue's rows and the teams are refused outside the host's approved Linear queues", async () => {
  const world = fixture(rowsOf([]));
  try {
    expect((await world.read(queueRows(), ["linear:ops"])).status).toBe(403);
    expect(
      (await world.read({ kind: "teams" }, ["jira:https://example.net:ENG"]))
        .status,
    ).toBe(403);
    expect((await world.read(queueRows(), ["ENG"])).status).toBe(200);
    expect((await world.read({ ...queueRows(), assignees: "u1" })).status).toBe(
      400,
    );
  } finally {
    world.close();
  }
});

test("a queue whose rows carry an issue of a served team outside the host's scope is refused, its content withheld", async () => {
  const child = node(1, { parent: "OPS-7" });
  const world = fixture(rowsOf([child]), ["ENG", "OPS"]);
  try {
    expect(await world.inventory()).toEqual(ok({ done: true }));
    const outside = (await world.read(queueRows(["u1"], ["Todo"]))).body
      .targets[0];
    expect(factOf(outside, "foreign")).toBe(true);
    expect(factOf(outside, "rows")).toEqual([]);
    expect(JSON.stringify(outside)).not.toContain("OPS-7");
    // A host whose scope holds both teams is served the row.
    const both = (
      await world.read(queueRows(["u1"], ["Todo"]), ["linear:eng", "OPS"])
    ).body.targets[0];
    expect(factOf(both, "foreign")).toBe(false);
    expect(factOf(both, "rows")).toHaveLength(1);
  } finally {
    world.close();
  }
});

/** Issue `n` of `team` as a read keeps it: its facts, its row, and whether it is owed a read. */
function heldIssue(
  n: number,
  key: string,
  team: string,
  shape: Shape = {},
  mark = false,
): TargetWrite {
  const {
    id: _id,
    team: _team,
    archivedAt: _archived,
    ...row
  } = node(n, shape);
  return {
    target: issueTarget(uuid(n)),
    kind: "linear",
    placement: { scope: team, departed: false, version: START - 1 },
    facts: [
      { fact: "issue", value: { identifier: key }, version: START - 1 },
      {
        fact: ROW_FACT,
        value: { ...row, identifier: key } as never,
        version: START - 1,
      },
    ],
    ...(mark ? { mark: true } : {}),
  };
}

test("a queue is behind while an issue one of its rows names is owed a read, however many others are", async () => {
  const world = fixture(rowsOf([]), ["ENG", "OPS"]);
  try {
    const blocked = heldIssue(1, "ENG-1", "ENG", {
      blockedBy: [{ key: "OPS-300", type: "started" }],
    });
    expect((await world.put([blocked], START - 1)).ok).toBe(true);
    // 300 issues of another served team owed a read, the blocker last.
    for (let first = 1; first <= 300; first += 50) {
      const batch = Array.from({ length: 50 }, (_, i) =>
        heldIssue(1000 + first + i, `OPS-${first + i}`, "OPS", {}, true),
      );
      expect((await world.put(batch)).ok).toBe(true);
    }
    const answer = (
      await world.read(queueRows(["u1"], ["Todo"]), ["linear:eng", "OPS"])
    ).body.targets[0];
    expect(factOf(answer, "behind")).toBe(true);
  } finally {
    world.close();
  }
});

test("a queue is behind while an issue one of its rows names is gone or known by another key", async () => {
  const world = fixture(rowsOf([]), ["ENG"]);
  try {
    const blocked = heldIssue(1, "ENG-1", "ENG", {
      blockedBy: [{ key: "ENG-2", type: "started" }],
    });
    const blocker = heldIssue(2, "ENG-2", "ENG");
    expect((await world.put([blocked, blocker], START - 1)).ok).toBe(true);
    const behind = async () =>
      factOf(
        (await world.read(queueRows(["u1"], ["Todo"]))).body.targets[0],
        "behind",
      );
    expect(await behind()).toBe(false);
    // The blocker is now known by another key, as a team's renamed key gives it.
    expect(
      (await world.put([{ ...heldIssue(2, "ENG-20", "ENG") }], START - 1)).ok,
    ).toBe(true);
    expect(await behind()).toBe(true);
    // Gone from every served team: departed, its facts cleared.
    expect(
      (
        await world.put([
          {
            target: issueTarget(uuid(2)),
            kind: "linear",
            facts: [],
            placement: { scope: null, departed: true, version: START },
          },
        ])
      ).ok,
    ).toBe(true);
    expect(await behind()).toBe(true);
  } finally {
    world.close();
  }
});

test("a child's close or move marks the parent its row named, so the parent's row loses that open child", async () => {
  for (const change of ["closes", "moves to another parent"] as const) {
    const parent = node(5, {});
    Object.assign(parent, {
      allChildren: { nodes: [{ id: uuid(6) }] },
      children: conn([{ id: uuid(6) }]),
    });
    const other = node(7, {});
    const child = node(6, { parent: "ENG-5" });
    const issues = [parent, child, other];
    const world = fixture(rowsOf(issues, 5));
    try {
      expect(await world.inventory()).toEqual(ok({ done: true }));
      world.base.advance(60_000);
      const at = START + 60_000;
      if (change === "closes")
        Object.assign(child, {
          updatedAt: iso(at),
          state: { id: "s-Done", name: "Done", type: "completed" },
        });
      else
        Object.assign(child, {
          updatedAt: iso(at),
          parent: {
            identifier: "ENG-7",
            title: "ENG-7",
            description: "",
            parent: null,
          },
        });
      // The parent's own update time does not move: Linear's does not when a child changes.
      Object.assign(parent, { allChildren: { nodes: [] }, children: conn([]) });
      await world.put([
        {
          target: issueTarget(uuid(6)),
          kind: "linear",
          placement: { scope: "ENG", departed: false, version: at },
          facts: [
            {
              fact: "issue",
              value: { identifier: "ENG-6", id: uuid(6) },
              version: at,
            },
          ],
          mark: true,
        },
      ]);
      const marked = markedHandler(world.ports, world.reader, () => ok([]));
      for (let run = 0; run < 3; run++) {
        world.base.advance(11_000);
        expect(
          await marked(world.context(), {
            job: MARKED_JOB,
            dueAt: world.base.clock.now(),
          }),
        ).toEqual(ok(undefined));
      }
      const row = (await world.held(issueTarget(uuid(5))))?.facts[ROW_FACT]
        ?.value as { children: { nodes: unknown[] } } | undefined;
      expect([change, row?.children.nodes]).toEqual([change, []]);
    } finally {
      world.close();
    }
  }
});

test("one large epic neither bloats the copy nor stretches an answer: a row past its size is kept as a stand-in, and the queue reads as capped", async () => {
  const description = "x".repeat(40 * 1024);
  const child = node(1, { parent: "ENG-9" });
  Object.assign(child, {
    parent: { identifier: "ENG-9", title: "ENG-9", description, parent: null },
  });
  const world = fixture(rowsOf([child, node(9)], 5));
  try {
    expect(await world.inventory()).toEqual(ok({ done: true }));
    const held = (await world.held(issueTarget(uuid(1))))?.facts[ROW_FACT]
      ?.value;
    expect(JSON.stringify(held).length).toBeLessThan(1024);
    const answer = (await world.read(queueRows(["u1"], ["Todo"]))).body
      .targets[0];
    expect(factOf(answer, "capped")).toBe(true);
    expect(factOf(answer, "rows")).toEqual([]);
  } finally {
    world.close();
  }
});

test("an answer whose rows pass its size is answered as capped, with no rows", async () => {
  const description = "y".repeat(24 * 1024);
  const issues = Array.from({ length: 60 }, (_, i) => {
    const one = node(i + 1, { parent: "ENG-100" });
    Object.assign(one, {
      parent: {
        identifier: "ENG-100",
        title: "ENG-100",
        description,
        parent: null,
      },
    });
    return one;
  });
  const world = fixture(rowsOf([...issues, node(100)], 25));
  try {
    expect(await world.inventory()).toEqual(ok({ done: true }));
    const answer = (await world.read(queueRows(["u1"], ["Todo"]))).body
      .targets[0];
    expect(factOf(answer, "capped")).toBe(true);
    expect(factOf(answer, "rows")).toEqual([]);
  } finally {
    world.close();
  }
});

test("a change to an epic more rows carry than one change marks leaves them to the rows inventory, and their queue reads as behind", async () => {
  const epic = node(500);
  const world = fixture(rowsOf([epic]));
  try {
    const children = Array.from({ length: 101 }, (_, i) =>
      heldIssue(i + 1, `ENG-${i + 1}`, "ENG", { parent: "ENG-500" }),
    );
    for (let at = 0; at < children.length; at += 50)
      expect((await world.put(children.slice(at, at + 50), START - 1)).ok).toBe(
        true,
      );
    const held = heldIssue(500, "ENG-500", "ENG");
    expect((await world.put([held], START - 1)).ok).toBe(true);
    // The epic's title changes: its delivery marks it.
    world.base.advance(60_000);
    Object.assign(epic, { title: "renamed", updatedAt: iso(START + 60_000) });
    expect((await world.put([{ ...held, facts: [], mark: true }])).ok).toBe(
      true,
    );
    const marked = markedHandler(world.ports, world.reader, () => ok([]));
    for (let run = 0; run < 3; run++) {
      world.base.advance(11_000);
      expect(
        await marked(world.context(), {
          job: MARKED_JOB,
          dueAt: world.base.clock.now(),
        }),
      ).toEqual(ok(undefined));
    }
    expect(world.calls.filter((call) => call === "HubWorldIssue")).toEqual([
      "HubWorldIssue",
    ]);
    expect(
      factOf(
        (await world.read(queueRows(["u1"], ["Todo"]))).body.targets[0],
        "behind",
      ),
    ).toBe(true);
  } finally {
    world.close();
  }
});

test("the watch credential is refused for teams and queue-rows reads", async () => {
  const world = fixture(() => body({}));
  try {
    const watch = {
      ...host(["linear:eng"]),
      kind: "watch" as const,
    };
    const read = hostWorldReader(world.ports, world.reader, undefined, ["ENG"]);
    for (const target of [{ kind: "teams" }, queueRows(["u1"], ["Todo"])]) {
      const answered = await read(world.context(), watch, {
        targets: [target],
        notOlderThan: 0,
      });
      expect(answered.ok && answered.value.status).toBe(403);
      expect(answered.ok && JSON.parse(answered.value.body)).toMatchObject({
        error: {
          code: "outside-scope",
          reason: "the watch credential reads pull requests only",
        },
      });
    }
  } finally {
    world.close();
  }
});
