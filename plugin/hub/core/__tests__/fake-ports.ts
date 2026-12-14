/**
 * In-memory ports for the core's tests: each records the context every
 * call received, and answers from plain maps. Not an implementation of
 * any port's contract beyond what the tests read.
 */
import type { Defect, Outcome } from "../../../shared/outcome.ts";
import { failed, ok } from "../../../shared/outcome.ts";
import type { OutboundAnswer, OutboundOutcome } from "../outbound.ts";
import { canReplaceOwnerDisable } from "../owner-disables.ts";
import type { HeldTarget } from "../world-operations.ts";
import type { HubPorts } from "../ports.ts";
import type { UnitContext } from "../unit.ts";

export interface FakePorts extends HubPorts {
  /** Every port call's context, in order, with the port and method it reached. */
  readonly calls: Array<{ call: string; context: UnitContext }>;
  readonly defects: Defect[];
  readonly rows: Map<string, unknown>;
  /** Moves the pinned clock. */
  advance(ms: number): void;
}

export function fakePorts(startMs = 1_800_000_000_000): FakePorts {
  let now = startMs;
  const calls: FakePorts["calls"] = [];
  const defects: Defect[] = [];
  const rows = new Map<string, unknown>();
  const disables = new Map<
    string,
    import("../owner-operations.ts").OwnerDisable
  >();
  const seen = (call: string, context: UnitContext) =>
    calls.push({ call, context });
  const aborted = <Code extends string>(
    context: UnitContext,
    code: Code,
  ): Outcome<never, Code> | null =>
    context.signal.aborted ? failed(code, "the unit was stopped") : null;
  return {
    calls,
    defects,
    rows,
    advance: (ms) => {
      now += ms;
    },
    clock: { now: () => now },
    disableRecords: {
      read: async (context) => {
        seen("disableRecords.read", context);
        return aborted(context, "aborted") ?? ok([...disables.values()]);
      },
      write: async (context, record) => {
        seen("disableRecords.write", context);
        const stopped = aborted(context, "aborted");
        if (stopped) return stopped;
        const prior = disables.get(record.repository);
        if (!canReplaceOwnerDisable(prior, record))
          return failed("refused", "the owner disable record did not advance");
        disables.set(record.repository, record);
        return ok(undefined);
      },
    },
    storage: {
      run: async (context, partition, op, input) => {
        seen(`storage.${op.name}`, context);
        const stopped = aborted(context, "aborted");
        if (stopped) return stopped;
        const key = `${partition}/${op.name}`;
        if (op.kind === "change") rows.set(key, input);
        return ok(rows.get(key) as never);
      },
      batch: async (context, partition, steps) => {
        seen("storage.batch", context);
        const stopped = aborted(context, "aborted");
        if (stopped) return stopped;
        for (const { op, input } of steps)
          rows.set(`${partition}/${op.name}`, input);
        return ok(steps.map(({ input }) => input) as never);
      },
    },
    serving: {
      serve: async (context) => {
        seen("serving.serve", context);
        return ok(undefined);
      },
    },
    scheduling: {
      schedule: async (context) => {
        seen("scheduling.schedule", context);
        return ok(undefined);
      },
      runSoon: async (context) => {
        seen("scheduling.runSoon", context);
        return ok(undefined);
      },
      cancel: async (context) => {
        seen("scheduling.cancel", context);
        return ok(undefined);
      },
    },
    outbound: {
      call: async (context) => {
        seen("outbound.call", context);
        if (context.signal.aborted)
          return {
            ok: false,
            failure: { code: "unreachable", reason: "the unit was stopped" },
          };
        return ok({ status: 200, body: {}, notModified: false });
      },
    },
    changes: {
      moved: () => undefined,
      wait: async (context) => {
        seen("changes.wait", context);
        return "elapsed";
      },
    },
    observability: {
      event: (context) => {
        seen("observability.event", context);
        return ok(undefined);
      },
      metric: (context) => {
        seen("observability.metric", context);
        return ok(undefined);
      },
      span: (context) => {
        seen("observability.span", context);
        return ok(undefined);
      },
      defect: (context, defect) => {
        seen("observability.defect", context);
        defects.push(defect);
        return ok(undefined);
      },
    },
  };
}

/** What a GitHub repository holds, as a fake outbound answers a repository read from it. */
export interface FakeRepository {
  readonly open?: readonly unknown[];
  readonly closed?: readonly unknown[];
  readonly issues?: readonly unknown[];
  readonly assignedIssues?: readonly unknown[];
  /** Whether every answer is a `304 Not Modified`. */
  readonly notModified?: boolean;
}

/**
 * The answer a fake GitHub gives a repository read's request on `path`,
 * from `held`; null for a path a repository read does not ask.
 */
export function repositoryAnswer(
  path: string,
  held: FakeRepository,
): OutboundOutcome<OutboundAnswer> | null {
  const notModified = held.notModified ?? false;
  const answer = (body: unknown) =>
    ok({ status: notModified ? 304 : 200, body, notModified });
  if (path === "/graphql")
    return ok({
      status: 200,
      notModified: false,
      body: {
        repository: {
          nameWithOwner: "owner/project",
          issueTypes: { pageInfo: { hasNextPage: false }, nodes: [] },
          issueFields: { pageInfo: { hasNextPage: false }, nodes: [] },
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: held.assignedIssues ?? [],
          },
        },
      },
    });
  if (/^\/repos\/[^/]+\/[^/?]+$/u.test(path))
    return answer({ default_branch: "main", full_name: "owner/project" });
  if (path.includes("/issues?state=open")) return answer(held.issues ?? []);
  if (path.includes("/pulls?state=closed")) return answer(held.closed ?? []);
  if (path.includes("/pulls?state=open")) return answer(held.open ?? []);
  return null;
}

/** A completed pull-details GraphQL response. */
export function pullDetailsAnswer(
  threads: { id: string; isResolved: boolean }[] = [],
  closing: { number: number; repository: { nameWithOwner: string } }[] = [],
): OutboundOutcome<OutboundAnswer> {
  return ok({
    body: {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads },
          closingIssuesReferences: {
            pageInfo: { hasNextPage: false },
            nodes: closing,
          },
        },
      },
    },
    status: 200,
    notModified: false,
  });
}

/** A fresh held `repo` target whose assigned-issues listing is within the 304-skip window. */
export function freshRepoHeld(now: number): HeldTarget {
  const at = now - 60_000;
  return {
    target: "repo",
    kind: "repo",
    open: false,
    departed: false,
    copiedAt: at,
    confirmedAt: at,
    facts: {
      assignedIssues: { value: [], version: at, copiedAt: at, confirmedAt: at },
      assignedLogins: { value: {}, version: at, copiedAt: at, confirmedAt: at },
    },
  };
}

/** A GraphQL issue node shaped as `HubWorldGitHubIssue` returns it, for a transferred-issue check. */
export function movedGraphQLIssue(at: string): Record<string, unknown> {
  const empty = { pageInfo: { hasNextPage: false }, nodes: [] };
  return {
    id: "I_moved",
    number: 3,
    title: "Moved",
    state: "OPEN",
    stateReason: null,
    body: "Elsewhere now",
    url: "https://github.com/other/place/issues/3",
    createdAt: at,
    updatedAt: at,
    closedAt: null,
    repository: { nameWithOwner: "other/place" },
    labels: empty,
    assignees: { totalCount: 0, ...empty },
    milestone: null,
    parent: null,
    issueType: null,
    issueFieldValues: empty,
    subIssues: empty,
    blockedBy: empty,
    blocking: empty,
  };
}
