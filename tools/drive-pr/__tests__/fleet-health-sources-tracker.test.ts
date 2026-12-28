/**
 * fleet-health-sources-tracker.test.ts — the sensor's issue-tracker reads
 * (acceptance verdicts, comments, issues by id), against the Linear adapter
 * over a fake transport. Split from fleet-health-sources.test.ts so neither
 * file outgrows the size ratchet's limit.
 *
 * Every guard here is a way a tracker answer could shrink or lie without the
 * report saying so: an unreadable node, a malformed field, a missing page.
 * No network.
 */

import { describe, expect, it } from "bun:test";
import { parseTrackerConfig } from "../../../plugin/shared/tracker/config.ts";
import {
  type LinearTransport,
  linearTracker,
  parseIssueFact,
} from "../../../packages/harness/src/shared/tracker/linear.ts";
import type { Tracker } from "../../../plugin/shared/tracker/port.ts";
import {
  fetchAcceptedEpics,
  fetchEpicActivity,
  fetchEpicComments,
  fetchIssuesByIds,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-sources.ts";

const DAY = 86_400_000;
const WIN = {
  sinceMs: Date.parse("2026-09-01T00:00:00Z"),
  untilMs: Date.parse("2026-09-15T00:00:00Z"),
};

const STATES = parseTrackerConfig({}).states;

function trackerFor(graphql: LinearTransport): Tracker {
  return port(graphql);
}

function port(graphql: LinearTransport): Tracker {
  return linearTracker({ team: "ENG", states: STATES, transport: graphql });
}

describe("fetchAcceptedEpics", () => {
  const comment = (epic: string, verdict: string, at: string, tail = "") => ({
    body: `Verdict.\n<!-- epic-acceptance-verdict: ${verdict} -->${tail}`,
    createdAt: at,
    issue: { identifier: epic },
    user: { id: "u1", guest: false, teams: { nodes: [{ key: "ENG" }] } },
  });
  const run = (
    nodes: unknown[],
    fullByIssue?: Record<string, unknown[]>,
    gaps: string[] = [],
  ) =>
    fetchAcceptedEpics(
      port(async (query, vars) => {
        if (query.includes("TrackerComments(")) {
          const id = String(vars.id);
          const issueNodes =
            fullByIssue?.[id] ??
            nodes.filter(
              (n) =>
                typeof n === "object" &&
                n !== null &&
                (n as { issue?: { identifier?: string } }).issue?.identifier ===
                  id,
            );
          return {
            issue: {
              id: `uuid-${id}`,
              comments: {
                nodes: issueNodes,
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          };
        }
        return {
          comments: {
            nodes,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }),
      WIN,
      "epic",
      gaps,
    );

  it("counts ACCEPT and ACCEPT-WITH-FOLLOWUPS, not REJECT", async () => {
    const got = await run([
      comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z"),
      comment("ENG-2", "ACCEPT-WITH-FOLLOWUPS", "2026-09-05T00:00:00Z"),
      comment("ENG-3", "REJECT", "2026-09-05T00:00:00Z"),
    ]);
    expect([...got].sort()).toEqual(["ENG-1", "ENG-2"]);
  });

  it("lets a later REJECT override an earlier ACCEPT — the newest verdict decides", async () => {
    const got = await run([
      comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z"),
      comment("ENG-1", "REJECT", "2026-09-09T00:00:00Z"),
    ]);
    expect(got.size).toBe(0);
  });

  it("ignores a comment that merely quotes a verdict marker (it must be the LAST line)", async () => {
    const quoted = {
      body: "Quoting for context: <!-- epic-acceptance-verdict: ACCEPT -->\n\nand more prose",
      createdAt: "2026-09-05T00:00:00Z",
      issue: { identifier: "ENG-1" },
      user: { id: "u1", guest: false },
    };
    expect((await run([quoted])).size).toBe(0);
  });

  it("ignores a verdict from a guest or an unresolvable author — the marker is forgeable text", async () => {
    const forged = (user: unknown) => ({
      ...comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z"),
      user,
    });
    expect((await run([forged({ id: "g", guest: true })])).size).toBe(0);
    expect((await run([forged(null)])).size).toBe(0);
    expect((await run([forged(undefined)])).size).toBe(0);
    // `fetchEpicComments` requires a string id too: an id-less non-guest is untrusted.
    expect((await run([forged({ guest: false })])).size).toBe(0);
    expect((await run([forged({ id: 7, guest: false })])).size).toBe(0);
  });

  it("resolves an equal-createdAt tie the same way in either order, REJECT winning", async () => {
    const at = "2026-09-05T00:00:00Z";
    const a = comment("ENG-1", "ACCEPT", at);
    const r = comment("ENG-1", "REJECT", at);
    expect((await run([a, r])).size).toBe(0);
    expect((await run([r, a])).size).toBe(0);
  });

  it("asks the tracker only for this team’s epic-labelled issues", async () => {
    let seen: unknown;
    await fetchAcceptedEpics(
      port(async (_q, v) => {
        seen = v.filter;
        return {
          comments: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }),
      WIN,
      "epic",
    );
    expect((seen as { issue: unknown }).issue).toEqual({
      team: { key: { eq: "ENG" } },
      labels: { name: { eq: "epic" } },
    });
  });

  it("blocks acceptance when a newer edited metadata-only comment has its verdict marker removed", async () => {
    const accept = comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z");
    const removedMarker = {
      id: "c2",
      body: '<!-- jig-epic-acceptance\n{"kind":"epic-acceptance-meta"}\n-->',
      createdAt: "2026-09-06T00:00:00Z",
      editedAt: "2026-09-06T01:00:00Z",
      issue: { identifier: "ENG-1" },
      user: { id: "u1", guest: false, teams: { nodes: [{ key: "ENG" }] } },
    };
    // commentsContaining("epic-acceptance-verdict") returns only `accept`,
    // while the issue's full comment history includes `removedMarker`.
    const got = await run([accept], {
      "ENG-1": [accept, removedMarker],
    });
    expect(got.size).toBe(0);
  });

  it("blocks acceptance when a pre-window verdict comment was edited after the in-window ACCEPT", async () => {
    const accept = comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z");
    const editedOlderReject = {
      ...comment("ENG-1", "REJECT", "2026-08-20T00:00:00Z"),
      editedAt: "2026-09-06T00:00:00Z",
    };
    const got = await run([accept], {
      "ENG-1": [editedOlderReject, accept],
    });
    expect(got.size).toBe(0);
  });

  it("reports a gap when an in-window ACCEPT was edited after the window end, instead of reading its current body as history", async () => {
    const accept = {
      ...comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z"),
      editedAt: "2026-09-20T00:00:00Z",
    };
    const gaps: string[] = [];
    const got = await run([accept], { "ENG-1": [accept] }, gaps);
    expect(got.size).toBe(0);
    expect(gaps.join("\n")).toContain("edited at or after the window end");
  });

  it("reports a gap when a pre-window REJECT was edited after the window end, rather than letting the edit order it", async () => {
    const accept = comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z");
    const editedOlderReject = {
      ...comment("ENG-1", "REJECT", "2026-08-20T00:00:00Z"),
      editedAt: "2026-09-20T00:00:00Z",
    };
    const gaps: string[] = [];
    const got = await run(
      [accept],
      {
        "ENG-1": [editedOlderReject, accept],
      },
      gaps,
    );
    expect(got.size).toBe(0);
    expect(gaps.join("\n")).toContain("edited at or after the window end");
  });

  it("ignores verdict comments created after the window ends when verifying candidate epics", async () => {
    const accept = comment("ENG-1", "ACCEPT", "2026-09-05T00:00:00Z");
    const afterWindowReject = comment(
      "ENG-1",
      "REJECT",
      "2026-09-20T00:00:00Z",
    );
    const got = await run([accept], {
      "ENG-1": [accept, afterWindowReject],
    });
    expect([...got]).toEqual(["ENG-1"]);
  });
});

describe("tracker reads fail closed", () => {
  it("rejects a comment node it cannot read, since the dropped one could be the marker", async () => {
    const graphql: LinearTransport = async () => ({
      issue: {
        id: "uuid-1",
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { body: "ok", createdAt: "2026-09-01T00:00:00Z" },
            { body: 7 },
          ],
        },
      },
    });
    await expect(fetchEpicComments(port(graphql), "ENG-1")).rejects.toThrow(
      /unreadable comment node/,
    );
  });

  it("rejects a comment whose createdAt is unparseable, since lifecycle ordering and cooldown parse it", async () => {
    const graphql: LinearTransport = async () => ({
      issue: {
        id: "uuid-1",
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ body: "ok", createdAt: "not-a-date" }],
        },
      },
    });
    await expect(fetchEpicComments(port(graphql), "ENG-1")).rejects.toThrow(
      /unreadable comment node/,
    );
  });

  it("marks a comment trusted only for a non-guest user that resolves", async () => {
    const node = (user: unknown) => ({
      body: "b",
      createdAt: "2026-09-01T00:00:00Z",
      user,
    });
    const graphql: LinearTransport = async () => ({
      issue: {
        id: "uuid-1",
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            node({
              id: "u1",
              guest: false,
              teams: { nodes: [{ key: "ENG" }] },
            }),
            node({ id: "u2", guest: true, teams: { nodes: [{ key: "ENG" }] } }),
            node(null),
            { body: "b", createdAt: "2026-09-01T00:00:00Z" },
          ],
        },
      },
    });
    const got = await fetchEpicComments(port(graphql), "ENG-1");
    expect(got.comments.map((c) => c.trusted)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it("rejects an unreadable verdict node, since a skipped one could be the newest ACCEPT", async () => {
    await expect(
      fetchAcceptedEpics(
        port(async () => ({
          comments: {
            nodes: [{ body: "x", createdAt: "2026-09-01T00:00:00Z" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        })),
        WIN,
        "epic",
      ),
    ).rejects.toThrow(/unreadable node/);
  });

  it("returns every comment and the UUID across pages", async () => {
    let call = 0;
    const graphql: LinearTransport = async () => {
      call++;
      return {
        issue: {
          id: "uuid-1",
          comments: {
            pageInfo: {
              hasNextPage: call === 1,
              endCursor: call === 1 ? "c1" : null,
            },
            nodes: [
              { body: `page ${call}`, createdAt: "2026-09-01T00:00:00Z" },
            ],
          },
        },
      };
    };
    const got = await fetchEpicComments(port(graphql), "ENG-1");
    expect(got.uuid).toBe("uuid-1");
    expect(got.comments.map((c) => c.body)).toEqual(["page 1", "page 2"]);
  });

  it("fails on a repeated pagination cursor rather than looping or stopping short", async () => {
    const graphql: LinearTransport = async () => ({
      issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "same" } },
    });
    await expect(fetchIssuesByIds(port(graphql), ["ENG-1"])).rejects.toThrow(
      /cursor missing or repeated/,
    );
  });

  it("refuses an issue node whose creation time does not parse", () => {
    expect(() =>
      parseIssueFact({
        identifier: "ENG-1",
        createdAt: "not-a-date",
        labels: { nodes: [], pageInfo: { hasNextPage: false } },
        state: { type: "started" },
      }),
    ).toThrow(/createdAt is malformed/);
  });

  it("fails the read when an issue repeats across a page boundary", async () => {
    let call = 0;
    const graphql: LinearTransport = async () => {
      call += 1;
      return {
        issues: {
          nodes: [{ identifier: "ENG-1" }],
          pageInfo: {
            hasNextPage: call === 1,
            endCursor: call === 1 ? "c1" : null,
          },
        },
      };
    };
    await expect(fetchIssuesByIds(port(graphql), ["ENG-1"])).rejects.toThrow(
      /repeated across pages/,
    );
  });

  it("refuses an issue node without a creation time instead of defaulting it into the past", () => {
    expect(() =>
      parseIssueFact({
        identifier: "ENG-1",
        labels: { nodes: [], pageInfo: { hasNextPage: false } },
        state: { type: "started" },
      }),
    ).toThrow(/createdAt/);
  });

  it("refuses an issue whose title or description is present but not a string, and reads absent or null as empty", () => {
    const base = {
      identifier: "ENG-1",
      createdAt: "2026-09-01T00:00:00Z",
      state: { type: "started" },
      completedAt: null,
      labels: { nodes: [], pageInfo: { hasNextPage: false } },
    };
    expect(() => parseIssueFact({ ...base, title: 7 })).toThrow(
      /title is not a string/,
    );
    expect(() => parseIssueFact({ ...base, description: {} })).toThrow(
      /description is not a string/,
    );
    const empty = parseIssueFact({ ...base, description: null });
    expect(empty.description).toBe("");
    expect(parseIssueFact(base).title).toBe("");
  });

  it("refuses an issue or ancestor whose label connection is missing or malformed instead of reading it as no labels", () => {
    expect(() =>
      parseIssueFact({
        identifier: "ENG-1",
        createdAt: "2026-09-01T00:00:00Z",
        state: { type: "started" },
      }),
    ).toThrow(/labels/);
    expect(() =>
      parseIssueFact({
        identifier: "ENG-1",
        createdAt: "2026-09-01T00:00:00Z",
        labels: {
          nodes: [{ name: "epic" }, { nope: 1 }],
          pageInfo: { hasNextPage: false },
        },
      }),
    ).toThrow(/label node/);
    expect(() =>
      parseIssueFact({
        identifier: "ENG-1",
        createdAt: "2026-09-01T00:00:00Z",
        labels: { nodes: [], pageInfo: { hasNextPage: false } },
        parent: { identifier: "ENG-0" },
      }),
    ).toThrow(/ancestor ENG-0/);
  });

  it("refuses a present-but-unreadable parent instead of ending the ancestor walk early", () => {
    const base = {
      identifier: "ENG-1",
      createdAt: "2026-09-01T00:00:00Z",
      state: { type: "started" },
      completedAt: null,
      labels: { nodes: [], pageInfo: { hasNextPage: false } },
    };
    expect(() => parseIssueFact({ ...base, parent: {} })).toThrow(/ancestor/);
    expect(() =>
      parseIssueFact({ ...base, parent: { identifier: 3 } }),
    ).toThrow(/ancestor/);
    expect(() => parseIssueFact({ ...base, parent: "ENG-0" })).toThrow(
      /ancestor/,
    );
    expect(parseIssueFact({ ...base, parent: null }).ancestors).toEqual([]);
  });

  it("refuses a label list that may be a truncated prefix, or whose pageInfo is unreadable", () => {
    const base = {
      identifier: "ENG-1",
      createdAt: "2026-09-01T00:00:00Z",
      state: { type: "started" },
      completedAt: null,
    };
    expect(() =>
      parseIssueFact({
        ...base,
        labels: { nodes: [], pageInfo: { hasNextPage: true } },
      }),
    ).toThrow(/truncated/);
    expect(() => parseIssueFact({ ...base, labels: { nodes: [] } })).toThrow(
      /truncated or its pageInfo/,
    );
  });

  it("refuses an ancestry longer than the attribution walk can see", () => {
    const chain = (n: number): Record<string, unknown> | undefined =>
      n === 0
        ? undefined
        : {
            identifier: `ENG-${100 + n}`,
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
            parent: chain(n - 1),
          };
    const issue = (depth: number) => ({
      identifier: "ENG-1",
      createdAt: "2026-09-01T00:00:00Z",
      state: { type: "started" },
      completedAt: null,
      labels: { nodes: [], pageInfo: { hasNextPage: false } },
      parent: chain(depth),
    });
    expect(parseIssueFact(issue(5)).ancestors).toHaveLength(5);
    expect(() => parseIssueFact(issue(6))).toThrow(/more than 5 ancestors/);
  });

  it("reads the ancestor chain nearest first, with labels", () => {
    const node = parseIssueFact({
      identifier: "ENG-5",
      createdAt: "2026-09-01T00:00:00Z",
      labels: {
        nodes: [{ name: "follow-up" }],
        pageInfo: { hasNextPage: false },
      },
      state: { type: "started" },
      completedAt: null,
      parent: {
        identifier: "ENG-4",
        labels: { nodes: [], pageInfo: { hasNextPage: false } },
        parent: {
          identifier: "ENG-3",
          labels: {
            nodes: [{ name: "epic" }],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    });
    expect(node.ancestors).toEqual([
      { id: "ENG-4", labels: [] },
      { id: "ENG-3", labels: ["epic"] },
    ]);
    expect(DAY).toBeGreaterThan(0);
  });
});

describe("started epic activity census", () => {
  const epic = {
    id: "epic-id",
    identifier: "ENG-100",
    state: { type: "started" },
    startedAt: "2026-08-01T00:00:00Z",
    project: { name: "Platform" },
    assignee: null,
    labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "epic" }] },
  };
  const child = {
    identifier: "ENG-101",
    updatedAt: "2026-08-02T00:00:00Z",
    state: { type: "started" },
  };
  const connection = (
    nodes: unknown[],
    more = false,
    cursor: string | null = null,
  ) => ({
    issues: { nodes, pageInfo: { hasNextPage: more, endCursor: cursor } },
  });
  it("pages child activity independently of the window, including completed children", async () => {
    const calls: Record<string, unknown>[] = [];
    const port = trackerFor(async (_query, vars) => {
      calls.push(vars);
      if ("parent" in (vars.filter as Record<string, unknown>))
        return vars.after === null
          ? connection([child], true, "next")
          : connection([
              {
                identifier: "ENG-102",
                updatedAt: "2026-08-03T00:00:00Z",
                state: { type: "completed" },
              },
            ]);
      return connection([epic]);
    });
    const result = await fetchEpicActivity(port, "epic");
    expect(result).toEqual([
      {
        epic: "ENG-100",
        startedAt: epic.startedAt,
        project: "Platform",
        assignee: null,
        labels: ["epic"],
        children: [
          {
            issue: "ENG-101",
            updatedAt: "2026-08-02T00:00:00Z",
            stateType: "started",
          },
          {
            issue: "ENG-102",
            updatedAt: "2026-08-03T00:00:00Z",
            stateType: "completed",
          },
        ],
      },
    ]);
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => call.includeArchived)).toEqual([
      false,
      true,
      true,
    ]);
    expect(calls[0]?.filter).toEqual({
      team: { key: { eq: "ENG" } },
      labels: { name: { eq: "epic" } },
      state: { type: { eq: "started" } },
    });
  });
  it("stops the census before the next dispatch once the deadline fires", async () => {
    const controller = new AbortController();
    let calls = 0;
    const port = trackerFor(async () => {
      calls++;
      controller.abort();
      return connection([epic]);
    });
    await expect(
      fetchEpicActivity(port, "epic", controller.signal),
    ).rejects.toThrow("deadline");
    expect(calls).toBe(1);
  });
  it("fails on truncated and malformed child populations instead of declaring health", async () => {
    for (const response of [
      connection([child], true, null),
      connection([{ ...child, updatedAt: "bad" }]),
      connection([{ ...child, state: null }]),
      connection([child, child]),
    ]) {
      const port = trackerFor(async (_query, vars) =>
        "parent" in (vars.filter as Record<string, unknown>)
          ? response
          : connection([epic]),
      );
      await expect(fetchEpicActivity(port, "epic")).rejects.toThrow();
    }
  });
  it("fails on an epic whose labels are truncated or unreadable", async () => {
    for (const labels of [
      { pageInfo: { hasNextPage: true }, nodes: [] },
      { pageInfo: { hasNextPage: false } },
      null,
    ]) {
      const port = trackerFor(async (_query, vars) =>
        "parent" in (vars.filter as Record<string, unknown>)
          ? connection([])
          : connection([{ ...epic, labels }]),
      );
      await expect(fetchEpicActivity(port, "epic")).rejects.toThrow();
    }
  });
});
