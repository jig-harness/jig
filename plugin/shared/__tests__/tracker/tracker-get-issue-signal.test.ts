/**
 * `getIssue` takes the caller's signal on every adapter and gives it to each
 * request it makes, so a stalled issue read is cancelled in flight.
 */
import { describe, expect, it } from "bun:test";
import { parseTrackerConfig } from "../../tracker/config.ts";
import {
  type LinearTransport,
  linearTracker,
} from "../../../../packages/harness/src/shared/tracker/linear.ts";
import type { JiraTransport } from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";
import { conn, gitHub, issueNode, oneIssue } from "./github-fixtures.ts";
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
});
