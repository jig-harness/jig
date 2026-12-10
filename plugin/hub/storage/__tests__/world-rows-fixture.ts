/** Shared fixture helpers for Linear queue rows tests (`world-rows.test.ts`). */
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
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
  readWorldTargets,
  type TargetWrite,
  writeWorld,
} from "../../core/world-operations.ts";
import { worldReader } from "../../core/world-reader.ts";
import { stepRowsInventory } from "../../core/world-rows.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

export const START = 1_800_000_000_000;
export const iso = isoFromMs;
export const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const conn = (
  nodes: unknown[],
  more = false,
  endCursor: string | null = null,
) => ({
  pageInfo: { hasNextPage: more, endCursor },
  nodes,
});

export interface Shape {
  state?: string;
  type?: string;
  assignee?: string | null;
  createdAt?: number;
  updatedAt?: number;
  blockedBy?: { key: string; type: string }[];
  parent?: string | null;
}

/** The value of a held answer's fact `name`; undefined when it holds none. */
export function factOf(
  answer:
    | { facts: Record<string, { value: unknown } | undefined> }
    | null
    | undefined,
  name: string,
): unknown {
  return answer?.facts[name]?.value;
}

export function node(n: number, shape: Shape = {}): Record<string, unknown> {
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

export type Answer = (
  operation: string,
  variables: Record<string, unknown>,
) => OutboundOutcome<OutboundAnswer>;

export const body = (value: unknown): OutboundOutcome<OutboundAnswer> =>
  ok({ status: 200, body: value, notModified: false });

export function fixture(answer: Answer, served = ["ENG"]) {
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

export function host(queues: string[]): Authorized {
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

export const rowsOf =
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

export const queueRows = (assignees = ["u1"], states = ["Todo", "Doing"]) => ({
  kind: "queue-rows",
  queue: "ENG",
  assignees,
  states,
});
