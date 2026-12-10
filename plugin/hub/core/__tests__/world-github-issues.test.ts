import { describe, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { outboundFailure } from "../../../shared/outbound/failure.ts";
import { isoFromMs } from "../../../shared/time.ts";
import { repositoryPartition } from "../partitions.ts";
import type { OutboundAnswer, OutboundRequest } from "../outbound.ts";
import {
  ASSIGNED_ISSUES_FACT,
  ASSIGNED_ISSUE_PAGES,
  ASSIGNED_LOGINS_FACT,
  DISPATCH_ROW_FACT,
  ISSUE_STORES_FACT,
  readAssignedGitHubIssues,
  readGitHubIssueGraphQL,
  type GraphQLRead,
} from "../world-github-issues.ts";
import {
  readWorldTargets,
  type HeldFact,
  type TargetWrite,
} from "../world-operations.ts";
import { persistWorldRead } from "../world-read-write.ts";
import { worldReader } from "../world-reader.ts";
import { repositoryAnswer } from "./fake-ports.ts";
import { intakeHarness } from "./webhook-harness.ts";
import { runUnit, type UnitContext } from "../unit.ts";

const now = 1_700_000_000_000;
const at = isoFromMs(now);
const repo = "owner/project";
const partition = repositoryPartition(repo);
const context: UnitContext = {
  unit: "hub-github-issues-test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
};

function rawNode(
  number: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `I_kwDO${number}`,
    number,
    title: `Issue #${number}`,
    body: `Body of #${number}`,
    url: `https://github.com/${repo}/issues/${number}`,
    createdAt: at,
    updatedAt: at,
    closedAt: null,
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: repo },
    labels: {
      pageInfo: { hasNextPage: false },
      nodes: [{ name: "area:dispatch" }],
    },
    assignees: {
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      nodes: [{ id: "U_1", login: "Alice" }],
    },
    milestone: null,
    parent: null,
    issueType: { name: "Feature" },
    issueFieldValues: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          __typename: "IssueFieldSingleSelectValue",
          id: "IFV_1",
          name: "High",
          field: { name: "Priority" },
        },
      ],
    },
    subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
    blocking: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...overrides,
  };
}

function storesResponse(overrides: Record<string, unknown> = {}) {
  return {
    issueTypes: {
      pageInfo: { hasNextPage: false },
      nodes: [{ id: "IT_1", name: "Feature" }],
    },
    issueFields: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          __typename: "IssueFieldSingleSelect",
          id: "IF_1",
          name: "Priority",
          dataType: "SINGLE_SELECT",
          options: [{ id: "O_1", name: "High" }],
        },
      ],
    },
    ...overrides,
  };
}

describe("readAssignedGitHubIssues", () => {
  test("reads paginated assigned open issues, builds login index, stores, and confirmed issue writes", async () => {
    const pages: Array<{ after: unknown; first: unknown }> = [];
    const issue1 = rawNode(12, {
      assignees: {
        totalCount: 2,
        pageInfo: { hasNextPage: false },
        nodes: [
          { id: "U_1", login: "Alice" },
          { id: "U_2", login: "Bob" },
        ],
      },
    });
    const issue2 = rawNode(5, {
      assignees: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "U_2", login: "bob" }],
      },
    });
    const graphql: GraphQLRead = async (_ctx, op, _repo, _query, vars) => {
      expect(op).toBe("hub.world.issues");
      pages.push({ after: vars.after, first: vars.first });
      if (vars.after === null) {
        return ok<OutboundAnswer>({
          status: 200,
          notModified: false,
          body: {
            repository: {
              nameWithOwner: repo,
              ...storesResponse(),
              issues: {
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                nodes: [issue1],
              },
            },
          },
        });
      }
      return ok<OutboundAnswer>({
        status: 200,
        notModified: false,
        body: {
          repository: {
            nameWithOwner: repo,
            issues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [issue2],
            },
          },
        },
      });
    };

    const result = await readAssignedGitHubIssues(graphql, context, repo, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(pages).toEqual([
      { after: null, first: true },
      { after: "cursor-1", first: false },
    ]);
    const facts = Object.fromEntries(
      result.value.facts.map((f) => [f.fact, f.value]),
    );
    expect(facts[ASSIGNED_ISSUES_FACT]).toEqual([5, 12]);
    expect(facts[ASSIGNED_LOGINS_FACT]).toEqual({
      alice: [12],
      bob: [5, 12],
    });
    expect(facts[ISSUE_STORES_FACT]).toEqual({
      types: [{ id: "IT_1", name: "Feature" }],
      fields: [
        {
          id: "IF_1",
          name: "Priority",
          dataType: "SINGLE_SELECT",
          options: [{ id: "O_1", name: "High" }],
        },
      ],
      complete: true,
    });
    expect(result.value.writes).toHaveLength(2);
    const w12 = result.value.writes.find((w) => w.target === "issue:12");
    expect(w12?.confirmed).toBe(true);
    expect(w12?.open).toEqual({ value: true, version: now });
    expect(
      w12?.facts.find((f) => f.fact === DISPATCH_ROW_FACT)?.value as unknown,
    ).toEqual(issue1);
    expect(w12?.facts.find((f) => f.fact === "assignees")?.value).toEqual([
      "Alice",
      "Bob",
    ]);
  });

  test("pages issueFieldValues when a node has more than 25 field values", async () => {
    const ops: string[] = [];
    const node = rawNode(9, {
      issueFieldValues: {
        pageInfo: { hasNextPage: true },
        nodes: [],
      },
    });
    const fullField = {
      __typename: "IssueFieldSingleSelectValue",
      id: "IFV_99",
      name: "small",
      field: { name: "Effort" },
    };
    const graphql: GraphQLRead = async (_ctx, op, _repo, _query, vars) => {
      ops.push(op);
      if (op === "hub.world.issue-fields") {
        expect(vars.number).toBe(9);
        return ok<OutboundAnswer>({
          status: 200,
          notModified: false,
          body: {
            repository: {
              issue: {
                issueFieldValues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [fullField],
                },
              },
            },
          },
        });
      }
      return ok<OutboundAnswer>({
        status: 200,
        notModified: false,
        body: {
          repository: {
            nameWithOwner: repo,
            ...storesResponse(),
            issues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [node],
            },
          },
        },
      });
    };

    const result = await readAssignedGitHubIssues(graphql, context, repo, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ops).toEqual(["hub.world.issues", "hub.world.issue-fields"]);
    const row = result.value.writes[0]?.facts.find(
      (f) => f.fact === DISPATCH_ROW_FACT,
    )?.value as Record<string, unknown>;
    expect(row.issueFieldValues).toEqual({
      pageInfo: { hasNextPage: false },
      nodes: [fullField],
    });
  });

  test("caps cleanly past ASSIGNED_ISSUE_PAGES and sets assignedIssues and assignedLogins to null", async () => {
    let page = 0;
    const graphql: GraphQLRead = async () => {
      page++;
      return ok<OutboundAnswer>({
        status: 200,
        notModified: false,
        body: {
          repository: {
            nameWithOwner: repo,
            ...(page === 1 ? storesResponse() : {}),
            issues: {
              pageInfo: { hasNextPage: true, endCursor: `c-${page}` },
              nodes: [rawNode(page)],
            },
          },
        },
      });
    };
    const result = await readAssignedGitHubIssues(graphql, context, repo, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(page).toBe(ASSIGNED_ISSUE_PAGES);
    const facts = Object.fromEntries(
      result.value.facts.map((f) => [f.fact, f.value]),
    );
    expect(facts[ASSIGNED_ISSUES_FACT]).toBeNull();
    expect(facts[ASSIGNED_LOGINS_FACT]).toBeNull();
    expect(facts[ISSUE_STORES_FACT]).not.toBeNull();
  });

  test("sets assignedIssues and assignedLogins to null when any issue has truncated assignees", async () => {
    const truncated = rawNode(7, {
      assignees: {
        totalCount: 15,
        pageInfo: { hasNextPage: true },
        nodes: [{ id: "U_1", login: "Alice" }],
      },
    });
    const graphql: GraphQLRead = async () =>
      ok<OutboundAnswer>({
        status: 200,
        notModified: false,
        body: {
          repository: {
            nameWithOwner: repo,
            ...storesResponse(),
            issues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [truncated],
            },
          },
        },
      });
    const result = await readAssignedGitHubIssues(graphql, context, repo, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const facts = Object.fromEntries(
      result.value.facts.map((f) => [f.fact, f.value]),
    );
    expect(facts[ASSIGNED_ISSUES_FACT]).toBeNull();
    expect(facts[ASSIGNED_LOGINS_FACT]).toBeNull();
  });

  test("degrades server-fault to null facts while propagating local-contention, rate-limited, invalid, and malformed stores", async () => {
    const failWith =
      (
        code: "server-fault" | "rate-limited" | "invalid" | "local-contention",
      ): GraphQLRead =>
      async () => ({ ok: false, failure: outboundFailure(code, "boom") });

    const degraded = await readAssignedGitHubIssues(
      failWith("server-fault"),
      context,
      repo,
      now,
    );
    expect(degraded.ok).toBe(true);
    if (degraded.ok) {
      const facts = Object.fromEntries(
        degraded.value.facts.map((f) => [f.fact, f.value]),
      );
      expect(facts[ASSIGNED_ISSUES_FACT]).toBeNull();
      expect(facts[ASSIGNED_LOGINS_FACT]).toBeNull();
      expect(facts[ISSUE_STORES_FACT]).toBeNull();
    }

    expect(
      await readAssignedGitHubIssues(
        failWith("local-contention"),
        context,
        repo,
        now,
      ),
    ).toMatchObject({ ok: false, failure: { code: "local-contention" } });

    expect(
      await readAssignedGitHubIssues(
        failWith("rate-limited"),
        context,
        repo,
        now,
      ),
    ).toMatchObject({ ok: false, failure: { code: "rate-limited" } });

    expect(
      await readAssignedGitHubIssues(failWith("invalid"), context, repo, now),
    ).toMatchObject({ ok: false, failure: { code: "invalid" } });

    const badStores: GraphQLRead = async () =>
      ok<OutboundAnswer>({
        status: 200,
        notModified: false,
        body: {
          repository: {
            nameWithOwner: repo,
            issueTypes: "not-a-connection",
            issueFields: null,
            issues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      });
    expect(
      await readAssignedGitHubIssues(badStores, context, repo, now),
    ).toMatchObject({ ok: false, failure: { code: "invalid" } });
  });
});

describe("readGitHubIssueGraphQL", () => {
  test("reads a closed issue with dispatchRow and treats missing or transferred issues as gone", async () => {
    const closed = rawNode(42, {
      state: "CLOSED",
      stateReason: "COMPLETED",
      closedAt: at,
    });
    let body: unknown = {
      repository: { nameWithOwner: repo, issue: closed },
    };
    const graphql: GraphQLRead = async () =>
      ok<OutboundAnswer>({ status: 200, notModified: false, body });

    const found = await readGitHubIssueGraphQL(
      graphql,
      context,
      repo,
      "issue:42",
      now,
    );
    expect(found.ok).toBe(true);
    if (found.ok) {
      expect(found.value.writes[0]?.open).toEqual({
        value: false,
        version: now,
      });
      expect(
        found.value.writes[0]?.facts.find((f) => f.fact === "state")?.value,
      ).toBe("closed");
      expect(
        found.value.writes[0]?.facts.find((f) => f.fact === DISPATCH_ROW_FACT)
          ?.value as unknown,
      ).toEqual(closed);
    }

    body = { repository: { nameWithOwner: repo, issue: null } };
    const missing = await readGitHubIssueGraphQL(
      graphql,
      context,
      repo,
      "issue:42",
      now,
    );
    expect(missing).toMatchObject({
      ok: true,
      value: {
        writes: [
          {
            target: "issue:42",
            kind: "issue",
            moved: ["state"],
            open: { value: false },
          },
        ],
      },
    });
    // The held `dispatchRow` is not rewritten, so the moved `state` fact is
    // what stops it validating: a copy of a gone issue must not be served as
    // an open one.
    expect(
      missing.ok
        ? missing.value.writes[0]?.facts.find((f) => f.fact === "state")
        : undefined,
    ).toEqual({ fact: "state", value: "closed", version: now });

    body = {
      repository: {
        nameWithOwner: repo,
        issue: rawNode(42, { repository: { nameWithOwner: "other/repo" } }),
      },
    };
    const transferred = await readGitHubIssueGraphQL(
      graphql,
      context,
      repo,
      "issue:42",
      now,
    );
    expect(transferred).toMatchObject({
      ok: true,
      value: {
        writes: [
          {
            target: "issue:42",
            kind: "issue",
            open: { value: false },
            moved: ["state"],
          },
        ],
      },
    });
    expect(
      transferred.ok
        ? transferred.value.writes[0]?.facts.find((f) => f.fact === "state")
        : undefined,
    ).toEqual({ fact: "state", value: "closed", version: now });
  });

  test("propagates single-issue field-value pagination errors instead of confirming a truncated copy", async () => {
    const truncated = rawNode(42, {
      issueFieldValues: { pageInfo: { hasNextPage: true }, nodes: [] },
    });
    const graphql: GraphQLRead = async (_ctx, op) => {
      if (op === "hub.world.issue-fields")
        return { ok: false, failure: outboundFailure("server-fault", "boom") };
      return ok<OutboundAnswer>({
        status: 200,
        notModified: false,
        body: { repository: { nameWithOwner: repo, issue: truncated } },
      });
    };
    expect(
      await readGitHubIssueGraphQL(graphql, context, repo, "issue:42", now),
    ).toMatchObject({ ok: false, failure: { code: "server-fault" } });
  });
});

describe("worldReader and persistWorldRead integration", () => {
  test("skips GraphQL assigned-issues when REST is 304 and held assignedIssues is fresh, and confirms issue writes when it runs", async () => {
    const calls: OutboundRequest[] = [];
    const reader = worldReader(
      {
        clock: { now: () => now },
        outbound: {
          call: async (_ctx, request) => {
            calls.push(request);
            if (request.path === "/graphql") {
              return ok({
                status: 200,
                notModified: false,
                body: {
                  repository: {
                    nameWithOwner: repo,
                    ...storesResponse(),
                    issues: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [rawNode(12)],
                    },
                  },
                },
              });
            }
            return (
              repositoryAnswer(request.path, { notModified: true }) ??
              ok({ body: [], status: 304, notModified: true })
            );
          },
        },
      },
      [],
    );

    const freshAssigned: HeldFact = {
      value: [12],
      version: now - 60_000,
      copiedAt: now - 60_000,
      confirmedAt: now - 60_000,
    };
    const freshLogins: HeldFact = {
      value: { alice: [12] },
      version: now - 60_000,
      copiedAt: now - 60_000,
      confirmedAt: now - 60_000,
    };
    const heldRepo = {
      target: "repo",
      kind: "repo" as const,
      open: false,
      departed: false,
      copiedAt: now - 60_000,
      confirmedAt: now - 60_000,
      facts: {
        [ASSIGNED_ISSUES_FACT]: freshAssigned,
        [ASSIGNED_LOGINS_FACT]: freshLogins,
      },
    };
    const skipped = await reader.read(context, {
      kind: "repo",
      target: "repo",
      active: false,
      partition,
      held: heldRepo,
    });
    expect(skipped).toMatchObject({ ok: true, value: { notModified: true } });
    expect(calls.some((c) => c.path === "/graphql")).toBe(false);

    // An hourly sweep always refreshes GraphQL even on a 304 REST response within 5 minutes.
    calls.length = 0;
    const sweptRead = await reader.read(context, {
      kind: "repo",
      target: "repo",
      active: false,
      partition,
      held: heldRepo,
      swept: true,
    });
    expect(sweptRead.ok).toBe(true);
    expect(calls.some((c) => c.path === "/graphql")).toBe(true);

    calls.length = 0;
    const refreshed = await reader.read(context, {
      kind: "repo",
      target: "repo",
      active: false,
      partition,
    });
    expect(refreshed.ok).toBe(true);
    expect(calls.some((c) => c.path === "/graphql")).toBe(true);
    if (!refreshed.ok) return;

    const harness = intakeHarness();
    try {
      const saved = await runUnit(
        harness.ports,
        { name: "persist-test", timeoutMs: 5_000 },
        (unit) =>
          persistWorldRead(
            harness.ports,
            unit,
            partition,
            "repo",
            refreshed.value.writes as TargetWrite[],
            { at: now, swept: false },
          ),
      );
      expect(saved.ok).toBe(true);
      const held = await runUnit(
        harness.ports,
        { name: "read-test", timeoutMs: 5_000 },
        (unit) =>
          harness.ports.storage.run(unit, partition, readWorldTargets, {
            targets: ["repo", "issue:12"],
          }),
      );
      expect(held.ok).toBe(true);
      if (!held.ok) return;
      const issue12 = held.value.find((t) => t.target === "issue:12");
      expect(issue12?.confirmedAt).toBe(now);
      expect(issue12?.facts[DISPATCH_ROW_FACT]?.confirmedAt).toBe(now);
    } finally {
      harness.close();
    }
  });
});
