/**
 * `unrelate`: removing a `blocks` relation on each adapter, a missing one
 * being a no-op the same on every adapter, and the removal recorded in the
 * cost ledger by the adapter's own transport.
 */
import { scriptArgs } from "../skill-script.ts";
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import { jiraAuthorization } from "../../../../packages/harness/src/shared/tracker/jira/credential.ts";
import {
  httpTransport as jiraHttp,
  JiraApiError,
} from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";
import { httpTransport as gitHubHttp } from "../../../../packages/harness/src/shared/tracker/github/transport.ts";
import {
  httpTransport as linearHttp,
  LinearApiError,
  type LinearTransport,
  linearTracker,
} from "../../../../packages/harness/src/shared/tracker/linear.ts";
import {
  type Tracker,
  TrackerRequestError,
} from "../../../../plugin/shared/tracker/port.ts";
import {
  type CallRecord,
  withLedgerWriter,
} from "../../../../plugin/shared/outbound/ledger.ts";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
  writes,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  issue,
  jira,
  routes,
  SITE,
  writes as jiraWrites,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";

const STATES = parseTrackerConfig({}).states;

/** GitHub issues whose `blockedBy` lists are `blockers`, keyed by number. */
function gitHubBlocked(blockers: Record<number, number[]>) {
  const ref = (n: number) => ({
    number: n,
    repository: { nameWithOwner: "acme/app" },
  });
  return (c: {
    op: string;
    query: string;
    variables: Record<string, unknown>;
  }) => {
    if (c.op === "TrackerRemoveBlockedBy")
      return { removeBlockedBy: { issue: { id: "I_2" } } };
    const n = c.variables.number as number;
    const extra = c.query.includes("blockedBy")
      ? { blockedBy: conn((blockers[n] ?? []).map(ref)) }
      : {};
    return oneIssue(issueNode({ number: n, extra }));
  };
}

/** A Linear tracker answering the relation requests `unrelate` sends. */
function linearAnswers(relations: unknown[]) {
  return (query: string, variables: Record<string, unknown>): unknown => {
    if (query.includes("TrackerIssueId("))
      return {
        // Linear resolves a key whatever its case.
        issue: {
          id: `uuid-${String(variables.id).toUpperCase()}`,
          team: { id: "t" },
        },
      };
    if (query.includes("TrackerRelations("))
      return {
        issue: {
          relations: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: relations,
          },
        },
      };
    if (query.includes("TrackerUnrelate("))
      return { issueRelationDelete: { success: true } };
    throw new Error(`unexpected request: ${query.slice(0, 60)}`);
  };
}

function linear(relations: unknown[]) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> =
    [];
  const answer = linearAnswers(relations);
  const transport: LinearTransport = async (query, variables) => {
    calls.push({ query, variables });
    return answer(query, variables);
  };
  return {
    t: linearTracker({ team: "ENG", states: STATES, transport }),
    calls,
  };
}

const relation = (id: string, type: string, key: string) => ({
  id,
  type,
  relatedIssue: { id: `uuid-${key}`, identifier: key },
});

const LINK_TYPES = {
  issueLinkTypes: [
    { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
    { id: "2", name: "Relates", inward: "relates to", outward: "relates to" },
    {
      id: "3",
      name: "Duplicate",
      inward: "is duplicated by",
      outward: "duplicates",
    },
    { id: "5", name: "Precedes", inward: "follows", outward: "precedes" },
  ],
};

/** A Jira site where ENG-1 carries `links`; every link deletion succeeds. */
function jiraLinks(
  links: Array<{ type: string; outward?: string; inward?: string }>,
) {
  return routes({
    "GET issueLinkType": LINK_TYPES,
    "GET issue/ENG-1": issue({ key: "ENG-1", links }),
    "GET issue/ENG-2": issue({ key: "ENG-2" }),
    "GET issue/ENG-99": new JiraApiError("not found", { status: 404 }),
    "DELETE issueLink/l0": null,
    "DELETE issueLink/l1": null,
    "DELETE issueLink/l2": null,
  });
}

const blocksTwice = {
  issue_tracker: { jira: { link_types: { blocks: ["Blocks", "Precedes"] } } },
};

describe("missing issue keys in relation writes", () => {
  const missing = "ENG-99";
  const pairs = [
    [missing, "ENG-1"],
    ["ENG-1", missing],
  ] as const;
  const refusesMissing = async (result: Promise<unknown>) => {
    const error = await result.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TrackerRequestError);
    expect(error).toMatchObject({
      code: "unresolved",
      message: expect.stringContaining(missing),
    });
  };

  for (const operation of ["relate", "unrelate"] as const) {
    it(`Linear ${operation} names the missing issue before writing`, async () => {
      const answer = linearAnswers([]);
      const absent = new LinearApiError(
        "Entity not found: Issue",
        200,
        "not-found",
      );
      for (const response of [absent, { issue: null }]) {
        const mutations: string[] = [];
        const t = linearTracker({
          team: "ENG",
          states: STATES,
          transport: async (query, variables) => {
            if (query.trimStart().startsWith("mutation")) mutations.push(query);
            if (variables.id === missing) {
              if (response instanceof LinearApiError) throw response;
              return response;
            }
            return answer(query, variables);
          },
        });
        for (const [key, target] of pairs)
          await refusesMissing(t[operation](key, "blocks", target));
        expect(mutations).toEqual([]);
      }
    });

    it(`Jira ${operation} names the missing issue before writing`, async () => {
      const { t, calls } = jira(jiraLinks([]));
      for (const [key, target] of pairs)
        await refusesMissing(t[operation](key, "blocks", target));
      expect(jiraWrites(calls)).toEqual([]);
    });
  }
});

describe("unrelate on GitHub Issues", () => {
  it("removes the dependency the target holds on the issue", async () => {
    const { t, calls } = gitHub(gitHubBlocked({ 2: [1, 3] }));
    expect(await t.unrelate("#1", "blocks", "#2")).toBe(true);
    expect(writes(calls)).toEqual(["TrackerRemoveBlockedBy"]);
    expect(
      calls.find((c) => c.op === "TrackerRemoveBlockedBy")?.variables,
    ).toEqual({ issueId: "I_2", blockingIssueId: "I_1" });
  });

  it("writes nothing when the target holds no such dependency", async () => {
    const { t, calls } = gitHub(gitHubBlocked({ 2: [3] }));
    expect(await t.unrelate("#1", "blocks", "#2")).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an issue unrelated from itself, and a relation it cannot remove, before any request", async () => {
    const { t, calls } = gitHub(gitHubBlocked({}));
    await expect(t.unrelate("#1", "blocks", "#1")).rejects.toThrow("itself");
    await expect(t.unrelate("#1", "related" as "blocks", "#2")).rejects.toThrow(
      "not a relation unrelate removes",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("unrelate on Linear", () => {
  it("deletes the issue's blocks relation to the target, and no other", async () => {
    const { t, calls } = linear([
      relation("r1", "blocks", "ENG-2"),
      relation("r2", "related", "ENG-2"),
      relation("r3", "blocks", "ENG-3"),
    ]);
    expect(await t.unrelate("ENG-1", "blocks", "ENG-2")).toBe(true);
    const deletes = calls.filter((c) => c.query.includes("TrackerUnrelate("));
    expect(deletes.map((c) => c.variables)).toEqual([{ id: "r1" }]);
  });

  it("writes nothing when the issue holds no such relation", async () => {
    const { t, calls } = linear([relation("r2", "related", "ENG-2")]);
    expect(await t.unrelate("ENG-1", "blocks", "ENG-2")).toBe(false);
    expect(calls.some((c) => c.query.includes("TrackerUnrelate("))).toBe(false);
  });

  it("refuses one issue named twice, whatever its spelling, and writes nothing", async () => {
    const { t, calls } = linear([relation("r1", "blocks", "ENG-1")]);
    await expect(t.unrelate("ENG-1", "blocks", "eng-1")).rejects.toThrow(
      "itself",
    );
    expect(calls.some((c) => c.query.includes("TrackerUnrelate("))).toBe(false);
  });

  it("fails when Linear reports the deletion did not succeed", async () => {
    const answer = linearAnswers([relation("r1", "blocks", "ENG-2")]);
    const t = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async (query, variables) =>
        query.includes("TrackerUnrelate(")
          ? { issueRelationDelete: { success: false } }
          : answer(query, variables),
    });
    await expect(t.unrelate("ENG-1", "blocks", "ENG-2")).rejects.toThrow(
      "did not succeed",
    );
  });
});

describe("unrelate on Jira", () => {
  it("deletes every link of a listed blocks type that carries the edge", async () => {
    const { t, calls } = jira(
      jiraLinks([
        { type: "Blocks", outward: "ENG-2" },
        { type: "Relates", outward: "ENG-2" },
        { type: "Precedes", outward: "ENG-2" },
      ]),
      blocksTwice,
    );
    expect(await t.unrelate("ENG-1", "blocks", "ENG-2")).toBe(true);
    expect(jiraWrites(calls)).toEqual([
      "DELETE issueLink/l0",
      "DELETE issueLink/l2",
    ]);
  });

  it("reads an inverted link type the other way round", async () => {
    const { t, calls } = jira(
      jiraLinks([
        { type: "Precedes", inward: "ENG-2" },
        { type: "Precedes", outward: "ENG-3" },
      ]),
      {
        issue_tracker: {
          jira: {
            link_types: { blocks: [{ name: "Precedes", inverted: true }] },
          },
        },
      },
    );
    expect(await t.unrelate("ENG-1", "blocks", "ENG-2")).toBe(true);
    expect(jiraWrites(calls)).toEqual(["DELETE issueLink/l0"]);
  });

  it("writes nothing when only the reverse edge or another relation links the two", async () => {
    const { t, calls } = jira(
      jiraLinks([
        { type: "Blocks", inward: "ENG-2" },
        { type: "Relates", outward: "ENG-2" },
      ]),
    );
    expect(await t.unrelate("ENG-1", "blocks", "ENG-2")).toBe(false);
    expect(jiraWrites(calls)).toEqual([]);
  });
});

/** Every call the ledger was handed while `fn` ran. */
async function ledgered(fn: () => Promise<unknown>): Promise<CallRecord[]> {
  const records: CallRecord[] = [];
  await withLedgerWriter((r) => records.push(r), fn);
  return records;
}

/** A fetch that answers a GraphQL request with `answer`'s data. */
function graphqlFetch(
  answer: (query: string, variables: Record<string, unknown>) => unknown,
): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    return Response.json({ data: answer(body.query, body.variables) });
  }) as unknown as typeof fetch;
}

describe("unrelate through each adapter's transport", () => {
  const removal = (records: CallRecord[]) =>
    records
      .map((r) => r.operation)
      .filter((op) => /remove|unrelate|delete/i.test(op));

  it("GitHub records the removal in the cost ledger", async () => {
    const answer = gitHubBlocked({ 2: [1] });
    const transport = gitHubHttp(
      "http://127.0.0.1/graphql",
      "t0k",
      graphqlFetch((query, variables) =>
        answer({
          op: /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?",
          query,
          variables,
        }),
      ),
      {},
    );
    const { t } = gitHub(() => undefined, {}, transport);
    const records = await ledgered(() => t.unrelate("#1", "blocks", "#2"));
    expect(removal(records)).toEqual(["TrackerRemoveBlockedBy"]);
  });

  it("Linear records the removal in the cost ledger", async () => {
    const t: Tracker = linearTracker({
      team: "ENG",
      states: STATES,
      transport: linearHttp(
        "lin_api_x",
        graphqlFetch(linearAnswers([relation("r1", "blocks", "ENG-2")])),
      ),
    });
    const records = await ledgered(() =>
      t.unrelate("ENG-1", "blocks", "ENG-2"),
    );
    expect(removal(records)).toEqual(["TrackerUnrelate"]);
  });

  it("Jira records the removal in the cost ledger", async () => {
    const answer = jiraLinks([{ type: "Blocks", outward: "ENG-2" }]);
    const site = jiraHttp(
      SITE,
      jiraAuthorization({ kind: "bearer", token: "t0k" }),
      (async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const path = new URL(String(url)).pathname.replace(
          /^\/rest\/api\/3\//,
          "",
        );
        const out = answer(
          {
            route: `${method} ${path}`,
            method: method as "GET",
            path,
            query: {},
            body: {},
          },
          0,
        );
        if (out instanceof Error) throw out;
        return out === null
          ? new Response(null, { status: 204 })
          : Response.json(out);
      }) as unknown as typeof fetch,
    );
    const { t } = jira(() => undefined, {}, site);
    const records = await ledgered(() =>
      t.unrelate("ENG-1", "blocks", "ENG-2"),
    );
    expect(removal(records)).toHaveLength(1);
    expect(removal(records)[0]).toContain("DELETE");
  });
});

describe("tracker.ts relation operations", () => {
  it("refuse a relation type before opening the tracker", () => {
    const dir = mkdtempSync(join(tmpdir(), "tracker-relation-type-"));
    try {
      // A tracker that cannot be opened: reaching it would exit 1, not 2.
      const overlay = join(dir, "overlay.yaml");
      writeFileSync(overlay, "issue_tracker:\n  adapter: nonesuch\n");
      const script = scriptArgs("do-item/tracker");
      for (const op of ["relate", "unrelate"]) {
        const r = spawnSync(
          process.execPath,
          [...script, op, "ENG-1", "parent", "ENG-2"],
          { env: { ...process.env, JIG_OVERLAY: overlay } },
        );
        expectSpawnExit(
          { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
          2,
          op,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
