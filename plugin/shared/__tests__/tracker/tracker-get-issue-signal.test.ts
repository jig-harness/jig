/**
 * `getIssue` takes the caller's signal on every adapter and gives it to each
 * request it makes, so a stalled issue read is cancelled in flight.
 */
import { describe, expect, it } from "bun:test";
import { facetInputs, parseTrackerConfig } from "../../tracker/config.ts";
import { resolveFacets } from "../../tracker/facets/config.ts";
import {
  type LinearTransport,
  linearTracker,
} from "../../../../packages/harness/src/shared/tracker/linear.ts";
import type { JiraTransport } from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";
import {
  conn,
  gitHub,
  issueNode,
  JIG_TAXONOMY,
  oneIssue,
} from "./github-fixtures.ts";
import {
  issue as jiraIssue,
  jira,
  MEMBER,
  page,
  routes,
} from "./jira-fixtures.ts";

const stopped = (message: string) => {
  const controller = new AbortController();
  controller.abort(new Error(message));
  return controller.signal;
};

/** A request that never answers and records what its signal does to it. */
function stall() {
  const asked = Promise.withResolvers<void>();
  const state = { requests: 0, cancelled: 0 };
  return {
    state,
    asked: asked.promise,
    request: (passed: AbortSignal | undefined) => {
      state.requests++;
      asked.resolve();
      if (passed === undefined) throw new Error("the signal was dropped");
      return new Promise<never>((_, reject) => {
        passed.addEventListener(
          "abort",
          () => {
            state.cancelled++;
            reject(passed.reason);
          },
          { once: true },
        );
      });
    },
  };
}

function linearIssue() {
  return {
    id: "uuid-1",
    identifier: "ENG-1",
    title: "t",
    description: "",
    url: null,
    archivedAt: null,
    priority: 2,
    estimate: null,
    state: { name: "Todo", type: "unstarted" },
    labels: {
      pageInfo: { hasNextPage: false },
      nodes: [{ name: "bug" }],
    },
    parent: null,
    children: { pageInfo: { hasNextPage: false }, nodes: [] },
    assignee: null,
    project: null,
  };
}

describe("GitHub adapter: the issue read's signal", () => {
  it("gives the signal to the issue request", async () => {
    const signal = new AbortController().signal;
    const seen: Array<AbortSignal | undefined> = [];
    const { t } = gitHub(
      () => {
        throw new Error("the fake route must not answer");
      },
      {},
      async (_query, _variables, passed) => {
        seen.push(passed);
        return oneIssue(
          issueNode({ number: 1, extra: { subIssues: conn([]) } }),
        );
      },
    );
    expect((await t.getIssue("#1", signal))?.identifier).toBe("#1");
    expect(seen).toEqual([signal]);
  });

  it("starts no request once the signal has aborted", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const { t } = gitHub(
      () => {
        throw new Error("the fake route must not answer");
      },
      {},
      async (_query, _variables, passed) => {
        seen.push(passed);
        return oneIssue(
          issueNode({ number: 1, extra: { subIssues: conn([]) } }),
        );
      },
    );
    await expect(t.getIssue("#1", stopped("deadline"))).rejects.toThrow(
      "deadline",
    );
    expect(seen).toEqual([]);
  });

  it("ends a hung issue read when its signal aborts", async () => {
    let asked = false;
    const { t } = gitHub(
      () => {
        throw new Error("the fake route must not answer");
      },
      {},
      async (_query, _variables, passed) => {
        asked = true;
        if (passed === undefined) throw new Error("the signal was dropped");
        return new Promise<never>((_, reject) => {
          passed.addEventListener("abort", () => reject(passed.reason), {
            once: true,
          });
        });
      },
    );
    const stop = new AbortController();
    const pending = t.getIssue("#1", stop.signal);
    expect(asked).toBe(true);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
  });

  it("cancels a stalled read of the issue's further field values", async () => {
    const values = stall();
    const { t } = gitHub(
      () => {
        throw new Error("the fake route must not answer");
      },
      {
        issue_tracker: {
          facets: { size: { store: "field", field: "Effort" } },
        },
        taxonomy: JIG_TAXONOMY,
      },
      async (query, _variables, passed) =>
        query.includes("TrackerIssueFieldValues(")
          ? values.request(passed)
          : oneIssue(
              issueNode({
                number: 1,
                extra: {
                  subIssues: conn([]),
                  issueFieldValues: conn([], "c1"),
                },
              }),
            ),
    );
    const stop = new AbortController();
    const pending = t.getIssue("#1", stop.signal);
    await Promise.race([values.asked, pending]);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect(values.state).toEqual({ requests: 1, cancelled: 1 });
  });
});

describe("Jira adapter: the issue read's signal", () => {
  it("gives the signal to the issue and children reads", async () => {
    const signal = new AbortController().signal;
    const { t, calls } = jira(
      routes({
        "GET issue/ENG-12": jiraIssue({ key: "ENG-12" }),
        "POST search/jql": page(),
      }),
    );
    expect((await t.getIssue("ENG-12", signal))?.identifier).toBe("ENG-12");
    const own = calls.filter((c) => c.path !== "myself");
    expect(own.map((c) => c.route)).toEqual([
      "GET issue/ENG-12",
      "POST search/jql",
    ]);
    expect(own.every((c) => c.signal === signal)).toBe(true);
  });

  it("starts no request once the signal has aborted", async () => {
    const { t, calls } = jira(
      routes({
        "GET issue/ENG-12": jiraIssue({ key: "ENG-12" }),
        "POST search/jql": page(),
      }),
    );
    await expect(t.getIssue("ENG-12", stopped("deadline"))).rejects.toThrow(
      "deadline",
    );
    expect(calls).toEqual([]);
  });

  it("ends a hung issue read when its signal aborts", async () => {
    let started!: () => void;
    const asked = new Promise<void>((resolve) => {
      started = resolve;
    });
    const transport: JiraTransport = async (request, passed) => {
      if (request.path === "myself") return MEMBER;
      started();
      if (passed === undefined) throw new Error("the signal was dropped");
      return new Promise<never>((_, reject) => {
        passed.addEventListener("abort", () => reject(passed.reason), {
          once: true,
        });
      });
    };
    const { t } = jira(
      () => new Error("the fake route must not answer"),
      {},
      transport,
    );
    const stop = new AbortController();
    const pending = t.getIssue("ENG-12", stop.signal);
    await asked;
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
  });
});

describe("Linear adapter: the issue read's signal", () => {
  const trackerWith = (transport: LinearTransport) => {
    const config = parseTrackerConfig({
      issue_tracker: { adapter: "linear", team: "ENG" },
    });
    return linearTracker({
      team: "ENG",
      states: config.states,
      transport,
    });
  };

  it("gives the signal to the issue request", async () => {
    const signal = new AbortController().signal;
    const seen: Array<AbortSignal | undefined> = [];
    const t = trackerWith(async (_query, _variables, passed) => {
      seen.push(passed);
      return { issue: linearIssue() };
    });
    expect((await t.getIssue("ENG-1", signal))?.identifier).toBe("ENG-1");
    expect(seen).toEqual([signal]);
  });

  it("starts no request once the signal has aborted", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const t = trackerWith(async (_query, _variables, passed) => {
      seen.push(passed);
      return { issue: linearIssue() };
    });
    await expect(t.getIssue("ENG-1", stopped("deadline"))).rejects.toThrow(
      "deadline",
    );
    expect(seen).toEqual([]);
  });

  it("ends a hung issue read when its signal aborts", async () => {
    let asked = false;
    const t = trackerWith(async (_query, _variables, passed) => {
      asked = true;
      if (passed === undefined) throw new Error("the signal was dropped");
      return new Promise<never>((_, reject) => {
        passed.addEventListener("abort", () => reject(passed.reason), {
          once: true,
        });
      });
    });
    const stop = new AbortController();
    const pending = t.getIssue("ENG-1", stop.signal);
    expect(asked).toBe(true);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
  });

  it("cancels a stalled read of the issue's further children", async () => {
    const children = stall();
    const t = trackerWith(async (query, _variables, passed) =>
      query.includes("TrackerChildren(")
        ? children.request(passed)
        : {
            issue: {
              ...linearIssue(),
              children: {
                pageInfo: { hasNextPage: true, endCursor: "c1" },
                nodes: [],
              },
            },
          },
    );
    const stop = new AbortController();
    const pending = t.getIssue("ENG-1", stop.signal);
    await Promise.race([children.asked, pending]);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect(children.state).toEqual({ requests: 1, cancelled: 1 });
  });
});

describe("Linear adapter: the estimate scale issue reads share", () => {
  const SCALE = {
    teams: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          key: "ENG",
          issueEstimationType: "fibonacci",
          issueEstimationAllowZero: false,
          issueEstimationExtended: false,
        },
      ],
    },
  };

  /** A tracker keeping size in the estimate, each scale read answered by `scale`. */
  const estimated = (
    scale: (passed: AbortSignal | undefined) => Promise<unknown>,
  ) => {
    const config = parseTrackerConfig({
      issue_tracker: {
        adapter: "linear",
        team: "ENG",
        facets: { size: { store: "native" } },
      },
    });
    return linearTracker({
      team: "ENG",
      states: config.states,
      facets: resolveFacets(facetInputs(config), {
        path: "label-taxonomy.yaml",
        ...JIG_TAXONOMY,
      }),
      transport: async (query, _variables, passed) =>
        query.includes("TrackerEstimates(")
          ? scale(passed)
          : { issue: { ...linearIssue(), estimate: 5 } },
    });
  };

  /** A scale read the test answers, which its signal cancels. */
  const heldScale = () => {
    const answer = Promise.withResolvers<unknown>();
    const held = stall();
    return {
      ...held,
      answer: () => answer.resolve(SCALE),
      request: (passed: AbortSignal | undefined) =>
        Promise.race([answer.promise, held.request(passed)]),
    };
  };

  /** Let every read already answered reach the scale it waits for. */
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("cancels the stalled scale read with its only caller, and reads it afresh for the next", async () => {
    const scale = stall();
    let reads = 0;
    const t = estimated(async (passed) =>
      ++reads === 1 ? scale.request(passed) : SCALE,
    );
    const stop = new AbortController();
    const pending = t.getIssue("ENG-1", stop.signal);
    await Promise.race([scale.asked, pending]);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect(scale.state).toEqual({ requests: 1, cancelled: 1 });
    expect((await t.getIssue("ENG-1"))?.size).toBe("large");
    expect(reads).toBe(2);
  });

  it("reads the scale afresh after an abandoned read that never ends", async () => {
    const asked = Promise.withResolvers<void>();
    let reads = 0;
    const t = estimated(async () => {
      if (++reads > 1) return SCALE;
      asked.resolve();
      return new Promise<never>(() => undefined);
    });
    const stop = new AbortController();
    const pending = t.getIssue("ENG-1", stop.signal);
    await Promise.race([asked.promise, pending]);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect((await t.getIssue("ENG-1"))?.size).toBe("large");
    expect(reads).toBe(2);
  });

  for (const [who, signal] of [
    ["with a signal of its own", () => new AbortController().signal],
    ["without a signal", () => undefined],
  ] as const)
    it(`keeps the scale read for a concurrent caller ${who}`, async () => {
      const scale = heldScale();
      const t = estimated(scale.request);
      const stop = new AbortController();
      const leaving = t.getIssue("ENG-1", stop.signal);
      const staying = t.getIssue("ENG-1", signal());
      await Promise.race([scale.asked, leaving, staying]);
      await settled();
      stop.abort(new Error("deadline"));
      await expect(leaving).rejects.toThrow("deadline");
      expect(scale.state).toEqual({ requests: 1, cancelled: 0 });
      scale.answer();
      expect((await staying)?.size).toBe("large");
      expect(scale.state.requests).toBe(1);
    });

  it("cancels the scale read once every caller sharing it has stopped", async () => {
    const scale = stall();
    const t = estimated(async (passed) => scale.request(passed));
    const first = new AbortController();
    const last = new AbortController();
    const one = t.getIssue("ENG-1", first.signal);
    const two = t.getIssue("ENG-1", last.signal);
    await Promise.race([scale.asked, one, two]);
    await settled();
    first.abort(new Error("first left"));
    await expect(one).rejects.toThrow("first left");
    expect(scale.state).toEqual({ requests: 1, cancelled: 0 });
    last.abort(new Error("last left"));
    await expect(two).rejects.toThrow("last left");
    expect(scale.state).toEqual({ requests: 1, cancelled: 1 });
  });
});
