import { describe, expect, jest, test } from "bun:test";
import type {
  FacetReadOptions,
  FacetStoreReport,
  Tracker,
} from "../../../../plugin/shared/tracker/port.ts";
import { JIRA_TIMEOUT_MS } from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";
import { JIG_TAXONOMY } from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  jira,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
import {
  ANSWER_MS,
  COUNT_MS,
  facetFindings,
  poolScopeFindings,
} from "../../../../packages/harness/src/skills/audit/lib/tracker-fit.ts";

/** A tracker of `adapter` whose `facetStores` reports `facets`, recording what it was asked. */
function tracker(
  facets: FacetStoreReport[] | Error,
  adapter = "github",
): { t: Tracker; asked: FacetReadOptions[] } {
  const asked: FacetReadOptions[] = [];
  const t = {
    adapter,
    async facetStores(options: FacetReadOptions = {}) {
      asked.push(options);
      if (facets instanceof Error) throw facets;
      return { facets, discovery: { status: "none", reason: "not read" } };
    },
  } as unknown as Tracker;
  return { t, asked };
}

describe("where the audited tracker keeps each facet", () => {
  test("offers the line that names a store in force, and fails a conflict", async () => {
    const { t, asked } = tracker([
      { facet: "type", store: "label", why: "configured" },
      {
        facet: "priority",
        store: "native",
        why: "detected",
        field: "Priority",
        pin: "issue_tracker.facets.priority: { store: native }",
      },
      {
        facet: "size",
        store: null,
        why: "conflict",
        problem: "size is in conflict: name one",
      },
    ]);
    expect(await facetFindings(t)).toEqual([
      {
        id: "suggestion:issue_tracker.facets.priority",
        severity: "suggestion",
        message:
          "priority is kept in the Priority field (detected), which no setting names, so every read and write of an issue waits on detecting it first; commit it: issue_tracker.facets.priority: { store: native }",
      },
      {
        id: "derivation:issue_tracker.facets.size",
        severity: "error",
        message:
          "size is in conflict: name one; until then every read and write of an issue fails",
      },
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.discovery).toBe(false);
    expect(asked[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("reports a detection it could not read as unchecked", async () => {
    const { t } = tracker([
      {
        facet: "type",
        store: "label",
        why: "default",
        detection: { status: "failed", error: "timed out", unavailable: true },
      },
    ]);
    expect((await facetFindings(t)).map((f) => [f.id, f.severity])).toEqual([
      ["unchecked:issue_tracker.facets.type", "warning"],
    ]);
    const failed = tracker(new Error("no answer"));
    expect(await facetFindings(failed.t)).toEqual([
      {
        id: "unchecked:issue_tracker.facets",
        severity: "warning",
        message:
          "where type, priority and size are kept is unchecked: no answer",
      },
    ]);
  });

  test.each([
    ["jira", "type", "native", "issue type does not exist"],
    ["jira", "size", "field", "field does not exist"],
    ["linear", "size", "native", "team estimates are disabled"],
    ["github", "priority", "native", "Priority field does not exist"],
  ] as const)(
    "reports a failed %s %s store",
    async (adapter, facet, store, error) => {
      const { t, asked } = tracker(
        [
          {
            facet,
            store,
            why: "configured",
            health: { status: "failed", error },
          },
        ],
        adapter,
      );
      expect(await facetFindings(t)).toEqual([
        {
          id: `derivation:issue_tracker.facets.${facet}`,
          severity: "error",
          message: `${facet}'s configured store cannot be used: ${error}; its reads and writes fail`,
        },
      ]);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.discovery).toBe(false);
      expect(asked[0]?.signal).toBeInstanceOf(AbortSignal);
    },
  );

  test.each(["jira", "linear"])(
    "does not offer GitHub detection advice for %s",
    async (adapter) => {
      const { t, asked } = tracker(
        [
          {
            facet: "size",
            store: "native",
            why: "configured",
            health: { status: "ok" },
          },
          { facet: "priority", store: "native", why: "default" },
          { facet: "type", store: null, why: "no facet" },
        ],
        adapter,
      );
      expect(await facetFindings(t)).toEqual([]);
      expect(asked).toHaveLength(1);
    },
  );

  test("reports a store probe the tracker could not answer as unchecked", async () => {
    const { t } = tracker(
      [
        {
          facet: "size",
          store: "native",
          why: "configured",
          health: { status: "failed", error: "timed out", unavailable: true },
        },
      ],
      "jira",
    );
    expect(await facetFindings(t)).toEqual([
      {
        id: "unchecked:issue_tracker.facets.size",
        severity: "warning",
        message:
          "whether size's configured store can be used is unchecked: timed out",
      },
    ]);
  });

  test.each(["jira", "linear"])(
    "reports an unreadable %s probe as unchecked",
    async (adapter) => {
      const { t } = tracker(new Error("no answer"), adapter);
      expect(await facetFindings(t)).toEqual([
        {
          id: "unchecked:issue_tracker.facets",
          severity: "warning",
          message:
            "where type, priority and size are kept is unchecked: no answer",
        },
      ]);
    },
  );
});

describe("a Jira facet field the create screens of filed issue types lack", () => {
  /** A project of Task, Bug and Sub-task whose create screens hold Story Points but those `lacking` names. */
  const site = (lacking: string[]) =>
    routes({
      "GET field": [
        {
          id: "customfield_10016",
          name: "Story Points",
          schema: { type: "number" },
        },
      ],
      "GET issue/createmeta/ENG/issuetypes": {
        issueTypes: [
          ["t1", "Task", false, 0],
          ["t2", "Bug", false, 0],
          ["t3", "Sub-task", true, -1],
        ].map(([id, name, subtask, hierarchyLevel]) => ({
          id,
          name,
          subtask,
          hierarchyLevel,
        })),
        startAt: 0,
        maxResults: 100,
        total: 3,
      },
      ...Object.fromEntries(
        [
          ["t1", "Task"],
          ["t2", "Bug"],
          ["t3", "Sub-task"],
        ].map(([id, name]) => [
          `GET issue/createmeta/ENG/issuetypes/${id}`,
          lacking.includes(name as string)
            ? { fields: [], startAt: 0, maxResults: 100, total: 0 }
            : {
                fields: [{ fieldId: "customfield_10016" }],
                startAt: 0,
                maxResults: 100,
                total: 1,
              },
        ]),
      ),
    });
  const overlay = {
    issue_tracker: {
      jira: { pool_issue_types: ["Task", "Bug"] },
      facets: {
        size: {
          store: "field",
          field: "Story Points",
          values: { xs: 1, small: 2, medium: 3, large: 5, xl: 8 },
        },
      },
    },
    taxonomy: JIG_TAXONOMY,
  };
  /** The size facet's findings; the site answers no priority question. */
  const sizeFindings = async (t: Parameters<typeof facetFindings>[0]) =>
    (await facetFindings(t)).filter((f) => f.id.endsWith(".size"));

  test("names each issue type whose create screen lacks the field", async () => {
    const { t } = jira(site(["Bug", "Sub-task"]), overlay);
    expect(await sizeFindings(t)).toEqual([
      {
        id: "derivation:issue_tracker.facets.size",
        severity: "error",
        message:
          "size's configured store cannot be used: size is kept in the field 'Story Points' (customfield_10016), which is not on the create screens of Sub-task and Bug in ENG; add it to those screens, or keep size in labels (store: label); filing a Sub-task or a Bug with the facet set fails",
      },
    ]);
  });

  test("stays silent when every create screen has it", async () => {
    const { t } = jira(site([]), overlay);
    expect(await sizeFindings(t)).toEqual([]);
  });
});

describe("the audit's deadline for one question to the tracker", () => {
  test("outlasts a Jira request's own, which names a stalled token command", () => {
    expect(ANSWER_MS).toBeGreaterThan(JIRA_TIMEOUT_MS);
  });
});

describe("the audit's open population scope counts", () => {
  test("reports estimates of the project and configured pool without reading issues", async () => {
    let seen: AbortSignal | undefined;
    const t = {
      poolScopeCounts: async (signal?: AbortSignal) => {
        seen = signal;
        return { project: 80, pool: 12, scoped: true, approximate: true };
      },
    } as unknown as Tracker;
    expect(await poolScopeFindings(t)).toEqual([
      {
        id: "info:issue_tracker.pool_scope",
        severity: "info",
        message:
          "open population (Jira's estimate of the open-issue query's selection; each issue type's own state map is not applied, so it can differ from the issues the pool reads): 80 issues in the project; 12 within the configured pool issue-type scope",
      },
    ]);
    expect(seen).toBeInstanceOf(AbortSignal);
  });
  test("reports an unscoped project and a failed count without assuming zero", async () => {
    const t = {
      poolScopeCounts: async () => ({
        project: 0,
        pool: 0,
        scoped: false,
        approximate: true,
      }),
    } as unknown as Tracker;
    expect((await poolScopeFindings(t))[0]?.message).toBe(
      "open population (Jira's estimate of the open-issue query's selection; each issue type's own state map is not applied, so it can differ from the issues the pool reads): 0 issues in the project; no pool issue-type scope is configured",
    );
    t.poolScopeCounts = async () => {
      throw new Error("unavailable");
    };
    expect(await poolScopeFindings(t)).toEqual([
      {
        id: "unchecked:issue_tracker.pool_scope",
        severity: "warning",
        message: "open population counts are unchecked: unavailable",
      },
    ]);
    expect(await poolScopeFindings({} as Tracker)).toEqual([]);
  });
  test("bounds the count by a few seconds, well inside one request's own deadline", () => {
    expect(COUNT_MS).toBeLessThanOrEqual(5_000);
    expect(COUNT_MS).toBeLessThan(JIRA_TIMEOUT_MS);
  });
  test("reports a count past its bound as unchecked, naming the bound, and waits no longer", async () => {
    let aborted = false;
    const t = {
      // Never answers, and ignores its signal: the bound alone ends the wait.
      poolScopeCounts: (signal?: AbortSignal) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise(() => {
          // Never settles.
        });
      },
    } as unknown as Tracker;
    expect(await poolScopeFindings(t, 50)).toEqual([
      {
        id: "unchecked:issue_tracker.pool_scope",
        severity: "warning",
        message:
          "open population counts are unchecked: no answer within 0.05 seconds",
      },
    ]);
    expect(aborted).toBe(true);
  });
  test("the default bound is COUNT_MS: unchecked at the bound, not before", async () => {
    jest.useFakeTimers();
    try {
      const t = {
        poolScopeCounts: () =>
          new Promise(() => {
            // Never settles.
          }),
      } as unknown as Tracker;
      let result: Awaited<ReturnType<typeof poolScopeFindings>> | undefined;
      const pending = poolScopeFindings(t).then((r) => {
        result = r;
      });
      jest.advanceTimersByTime(COUNT_MS - 1);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(result).toBeUndefined();
      jest.advanceTimersByTime(1);
      await pending;
      expect(result?.[0]?.message).toBe(
        `open population counts are unchecked: no answer within ${COUNT_MS / 1000} seconds`,
      );
    } finally {
      jest.useRealTimers();
    }
  });
  test("an answer produced from inside the abort does not beat the bound", async () => {
    const t = {
      poolScopeCounts: (signal?: AbortSignal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () =>
            resolve({ project: 1, pool: 1, scoped: false, approximate: true }),
          );
        }),
    } as unknown as Tracker;
    expect((await poolScopeFindings(t, 20))[0]?.id).toBe(
      "unchecked:issue_tracker.pool_scope",
    );
  });
  test("an abort listener that rejects does not replace the bound's message", async () => {
    const t = {
      poolScopeCounts: (signal?: AbortSignal) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new Error("listener failure")),
          );
        }),
    } as unknown as Tracker;
    expect((await poolScopeFindings(t, 20))[0]?.message).toBe(
      "open population counts are unchecked: no answer within 0.02 seconds",
    );
  });
});
