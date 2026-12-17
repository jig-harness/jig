import { describe, expect, it } from "bun:test";
import { setFallbackCounts } from "../../shared/outbound/fallback-share.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callerForChild } from "../../shared/outbound/ledger.ts";
import {
  credentialKey,
  TrackerRateLimited,
} from "../../shared/outbound/budget.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { isoFromMs } from "../../shared/time.ts";
import type { JiraRequest } from "../../skills/do-item/scripts/lib/tracker/jira/transport.ts";
import {
  liveJiraProbe,
  probeJira,
  type JiraProbeDeps,
} from "../lib/change-probe-jira.ts";
import {
  hasJiraProbeScope,
  jiraProbeScopes,
  rememberJiraRepository,
  type JiraProbeScope,
} from "../lib/jira-probe-scopes.ts";
import { cachedNativeProbeKeysResult } from "../lib/sources/served-reads.ts";
import { snapshotOf } from "../lib/sources/queue-snapshot.ts";
import {
  parseMachineConfigText,
  type MachineConfig,
} from "../lib/machine-config.ts";
import type { PickupReads } from "../lib/pickup-reads.ts";
import { readSection } from "../lib/section.ts";

const MINUTE = 60_000;
const BEGIN = Date.parse("2026-02-01T10:00:00Z");
const machineRead = parseMachineConfigText(
  "change_probe: { forge: false, jira: 1m }",
  "test.yaml",
);
if (!machineRead.ok) throw new Error(machineRead.failure.reason);
const machine: MachineConfig = machineRead.value;

const savedIssue = {
  identifier: "APP-7",
  title: "Saved issue",
  url: null,
  priority: 2,
  type: null,
  size: null,
  createdAt: "2026-02-01T10:00:00Z",
  state: { id: "open", name: "Open", type: "started" },
  assignee: null,
  labels: [],
  isEpic: false,
  hasOpenChildren: false,
  truncated: [],
  nativeRow: {
    identifier: "APP-7",
    value: {
      issue: {
        key: "APP-7",
        fields: {
          summary: "Saved issue",
          status: {
            id: "open",
            name: "Open",
            statusCategory: { key: "indeterminate" },
          },
          issuetype: { name: "Task" },
          created: "2026-02-01T10:00:00Z",
          updated: "2026-02-01T10:00:00Z",
        },
      },
      children: [],
    },
  },
};

function savedSnapshot(issue: unknown = savedIssue, relations: unknown[] = []) {
  return {
    version: 1,
    readAt: 1000,
    fullAt: 1000,
    since: isoFromMs(0),
    open: [{ issue, relations, parent: null }],
    progress: [],
    pool: {},
  };
}

function fake(dir: string): {
  deps: JiraProbeDeps;
  clock: { now: number };
  calls: JiraRequest[];
  wakes: string[];
  issues: { key: string; assignee: string | null; updated: number }[];
  scope: JiraProbeScope;
} {
  const clock = { now: BEGIN };
  const calls: JiraRequest[] = [];
  const wakes: string[] = [];
  const issues: { key: string; assignee: string | null; updated: number }[] =
    [];
  const scope: JiraProbeScope = {
    id: "site/project/credential",
    project: "APP",
    owner: "jira:credential",
    paths: ["/repos/app", "/repos/app-documentation"],
    identities: ["served"],
    keys: ["APP-7"],
    async transport(request) {
      expect(callerForChild()).toBe("probe");
      calls.push(request);
      const { jql, maxResults } = request.body as {
        jql: string;
        maxResults: number;
      };
      expect(request).toMatchObject({
        method: "POST",
        path: "search/jql",
        probe: true,
      });
      expect(jql).toContain(
        '((project = APP AND assignee in ("served")) OR key in (APP-7))',
      );
      expect(maxResults).toBe(1);
      const lower = Number(jql.match(/updated >= (\d+)/)?.[1]);
      const upper = Number(jql.match(/updated < (\d+)/)?.[1]);
      const matched = issues.filter(
        ({ updated, assignee, key }) =>
          updated >= lower &&
          updated < upper &&
          ((key.startsWith("APP-") && assignee === "served") ||
            key === "APP-7"),
      );
      return {
        issues: matched.slice(0, maxResults),
        isLast: matched.length <= maxResults,
      };
    },
  };
  return {
    deps: {
      ...liveJiraProbe,
      dir,
      clock: { now: () => clock.now },
      scopes: async () => ok({ scopes: [scope], dropped: [] }),
      wake: async (path) => {
        wakes.push(path);
        return ok("woken");
      },
      allowance: () => null,
    },
    clock,
    calls,
    wakes,
    issues,
    scope,
  };
}

async function fixture(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "jira-change-probe-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the Jira change probe", () => {
  it("rejects incomplete saved issue and relation shapes before serving them", () => {
    expect(
      snapshotOf(
        savedSnapshot({ ...savedIssue, state: { id: "open", name: "Open" } }),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(savedSnapshot({ ...savedIssue, assignee: {} }), "jira"),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot(savedIssue, [{ issue: "APP-8", state: null }]),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot(savedIssue, [
          { issue: "APP-8", type: "blocked_by", state: "started" },
        ]),
        "jira",
      ),
    ).not.toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({ ...savedIssue, nativeRow: { identifier: "APP-7" } }),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({ ...savedIssue, nativeRow: undefined }),
        "jira",
      ),
    ).not.toBeNull();
    const nativeShape = JSON.stringify(["queue-state:Open"]);
    expect(
      snapshotOf(
        {
          ...savedSnapshot({ ...savedIssue, nativeRow: undefined }),
          shape: nativeShape,
        },
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf({ ...savedSnapshot(), shape: nativeShape }, "jira"),
    ).not.toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: {
            identifier: "APP-7",
            value: { issue: {}, children: [null] },
          },
        }),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: { identifier: "APP-7", value: {} },
        }),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: { identifier: "APP-7", value: {} },
        }),
        "github",
      ),
    ).not.toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: {
            ...savedIssue.nativeRow,
            value: {
              ...savedIssue.nativeRow.value,
              issue: {
                ...savedIssue.nativeRow.value.issue,
                fields: {
                  ...savedIssue.nativeRow.value.issue.fields,
                  status: { id: "open", name: "Open" },
                },
              },
            },
          },
        }),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: {
            ...savedIssue.nativeRow,
            value: {
              ...savedIssue.nativeRow.value,
              issue: {
                ...savedIssue.nativeRow.value.issue,
                fields: {
                  ...savedIssue.nativeRow.value.issue.fields,
                  updated: "not a timestamp",
                },
              },
            },
          },
        }),
        "jira",
      ),
    ).toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: {
            ...savedIssue.nativeRow,
            value: {
              ...savedIssue.nativeRow.value,
              children: [
                {
                  key: "APP-8",
                  fields: {
                    parent: { key: "APP-7" },
                    status: {
                      name: "Open",
                      statusCategory: { key: "indeterminate" },
                    },
                    issuetype: { name: "Task" },
                  },
                },
              ],
            },
          },
        }),
        "jira",
      ),
    ).not.toBeNull();
    expect(
      snapshotOf(
        savedSnapshot({
          ...savedIssue,
          nativeRow: {
            ...savedIssue.nativeRow,
            value: {
              ...savedIssue.nativeRow.value,
              children: [
                {
                  key: "APP-8",
                  fields: {
                    parent: { key: "APP-7" },
                    status: {
                      name: "Open",
                      statusCategory: { key: "indeterminate" },
                    },
                    issuetype: { name: "Task" },
                    resolution: { name: 7 },
                  },
                },
              ],
            },
          },
        }),
        "jira",
      ),
    ).toBeNull();
  });

  it("retains only unreadable repository paths, not ones removed from the configuration", async () => {
    await fixture(async (dir) => {
      const { deps, clock, scope } = fake(dir);
      const state = () =>
        JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as {
          scopes: Record<string, { checkedAt: number; paths?: string[] }>;
        };
      const [app, documentation] = scope.paths as [string, string];
      await probeJira(machine, true, deps);
      expect(state().scopes[scope.id]?.paths).toEqual([app, documentation]);

      // A repository that only failed to read keeps its path and older cursor.
      deps.scopes = async () =>
        ok({ scopes: [{ ...scope, paths: [app] }], dropped: [documentation] });
      const before = state().scopes[scope.id]?.checkedAt;
      clock.now += 5 * MINUTE;
      await probeJira(machine, true, deps);
      expect(state().scopes[scope.id]).toMatchObject({
        checkedAt: before,
        paths: [app, documentation],
      });

      // Once it reads again its cursor advances over both repositories.
      deps.scopes = async () => ok({ scopes: [scope], dropped: [] });
      clock.now += 5 * MINUTE;
      await probeJira(machine, true, deps);
      expect(state().scopes[scope.id]?.paths).toEqual([app, documentation]);
      expect(state().scopes[scope.id]?.checkedAt).toBeGreaterThan(before ?? 0);

      // Removing a repository from the configuration stops retaining its path.
      deps.scopes = async () =>
        ok({ scopes: [{ ...scope, paths: [app] }], dropped: [] });
      clock.now += 5 * MINUTE;
      await probeJira(machine, true, deps);
      expect(state().scopes[scope.id]?.paths).toEqual([app]);
    });
  });

  it("uses one existence search for each scope and wakes it for a comment, assignment or transition", async () => {
    await fixture(async (dir) => {
      const { deps, clock, calls, wakes, issues, scope } = fake(dir);
      // A comment on a named issue and a newer update in an unrelated project.
      issues.push({ key: "APP-7", assignee: null, updated: BEGIN - MINUTE });
      issues.push({
        key: "OTHER-1",
        assignee: "served",
        updated: BEGIN - 1000,
      });
      const dry = await probeJira(machine, false, deps);
      expect(dry.scopes[0]?.status).toBe("changed");
      expect(wakes).toEqual([]);
      expect(existsSync(join(dir, "state.json"))).toBe(false);

      const comment = await probeJira(machine, true, deps);
      expect(comment.scopes[0]).toMatchObject({
        status: "changed",
        calls: 1,
        estimatedPoints: 2,
      });
      expect(wakes.splice(0)).toEqual(scope.paths);

      // A new assignment enters the served queue without being named before.
      const assigned = {
        key: "APP-8",
        assignee: "served",
        updated: BEGIN + MINUTE,
      };
      issues.push(assigned);
      clock.now += 5 * MINUTE;
      const assignment = await probeJira(machine, true, deps);
      expect(assignment.scopes[0]?.status).toBe("changed");
      expect(wakes.splice(0)).toEqual(scope.paths);

      // Jira updates the timestamp of a state transition on the same issue.
      assigned.updated = clock.now + MINUTE;
      clock.now += 5 * MINUTE;
      const transition = await probeJira(machine, true, deps);
      expect(transition.scopes[0]?.status).toBe("changed");
      expect(wakes.splice(0)).toEqual(scope.paths);

      clock.now += 5 * MINUTE;
      const unchanged = await probeJira(machine, true, deps);
      expect(unchanged.scopes[0]).toMatchObject({
        status: "unchanged",
        calls: 1,
        estimatedPoints: 1,
      });
      expect(wakes).toEqual([]);
      expect(calls).toHaveLength(5);
    });
  });

  it("holds the scope through Retry-After without waking or advancing the saved boundary", async () => {
    await fixture(async (dir) => {
      const { deps, clock, calls, wakes, scope, issues } = fake(dir);
      issues.push({ key: "APP-7", assignee: null, updated: BEGIN - MINUTE });
      const original = scope.transport;
      const reset = BEGIN + 12 * MINUTE;
      scope.transport = async (request, signal) => {
        if (clock.now === BEGIN) {
          calls.push(request);
          throw new TrackerRateLimited("jira", reset, "HTTP 429");
        }
        return original(request, signal);
      };
      const refused = await probeJira(machine, true, deps);
      expect(refused.scopes[0]).toMatchObject({
        status: "refused",
        until: isoFromMs(reset),
      });
      for (const passed of [5, 10]) {
        clock.now = BEGIN + passed * MINUTE;
        const held = await probeJira(machine, true, deps);
        expect(held.scopes[0]).toMatchObject({
          status: "refused",
          until: isoFromMs(reset),
        });
      }
      expect(wakes).toEqual([]);
      expect(calls).toHaveLength(1);
      clock.now = reset;
      const cleared = await probeJira(machine, true, deps);
      expect(cleared.scopes[0]?.status).toBe("changed");
      expect(cleared.scopes[0]?.since).toBe(refused.scopes[0]?.since);
      expect(wakes).toEqual(scope.paths);
      expect(calls).toHaveLength(2);
    });
  });

  it("preserves the first search boundary when a wake fails", async () => {
    await fixture(async (dir) => {
      const { deps, clock, wakes, scope, issues } = fake(dir);
      const wake = deps.wake;
      deps.wake = async (path, reason) =>
        clock.now === BEGIN
          ? failed("failed", "wake refused")
          : wake(path, reason);
      issues.push({ key: "APP-7", assignee: null, updated: BEGIN - MINUTE });
      const first = await probeJira(machine, true, deps);
      expect(first.unkept).toBe("a wake did not record");
      clock.now += 5 * MINUTE;
      const recovered = await probeJira(machine, true, deps);
      expect(recovered.scopes[0]).toMatchObject({
        status: "changed",
        since: first.scopes[0]?.since,
      });
      expect(wakes).toEqual(scope.paths);
    });
  });

  it("retries the first search boundary after Jira gives no answer", async () => {
    await fixture(async (dir) => {
      const { deps, clock, wakes, scope, issues } = fake(dir);
      const original = scope.transport;
      scope.transport = async (request, signal) => {
        if (clock.now === BEGIN) throw new Error("no Jira answer");
        return original(request, signal);
      };
      issues.push({ key: "APP-7", assignee: null, updated: BEGIN - MINUTE });
      const first = await probeJira(machine, true, deps);
      expect(first.scopes[0]?.status).toBe("unreadable");
      expect(wakes).toEqual([]);
      clock.now += 5 * MINUTE;
      const recovered = await probeJira(machine, true, deps);
      expect(recovered.scopes[0]).toMatchObject({
        status: "changed",
        since: first.scopes[0]?.since,
      });
      expect(wakes).toEqual(scope.paths);
    });
  });

  it("covers the whole interval when the previous Jira probe ran more than an hour ago", async () => {
    await fixture(async (dir) => {
      const { deps, clock, wakes, scope, issues } = fake(dir);
      const first = await probeJira(machine, true, deps);
      expect(first.scopes[0]?.status).toBe("unchanged");
      issues.push({ key: "APP-7", assignee: null, updated: BEGIN + MINUTE });
      clock.now += 120 * MINUTE;
      const later = await probeJira(machine, true, deps);
      expect(later.scopes[0]?.status).toBe("changed");
      expect(wakes).toEqual(scope.paths);
    });
  });

  it("uses five minutes before a quota answer and computes the floor from the observed allowance", async () => {
    await fixture(async (dir) => {
      const { deps, clock, calls } = fake(dir);
      await probeJira(machine, true, deps);
      clock.now += MINUTE;
      expect(await probeJira(machine, true, deps)).toMatchObject({
        status: "waiting",
        floorSeconds: 300,
        next: isoFromMs(BEGIN + 5 * MINUTE),
      });
      // Two points per search at a 10% share of 120 points an hour gives ten minutes.
      deps.allowance = () => 120;
      clock.now = BEGIN + 5 * MINUTE;
      expect(await probeJira(machine, true, deps)).toMatchObject({
        status: "waiting",
        floorSeconds: 600,
        next: isoFromMs(BEGIN + 10 * MINUTE),
      });
      expect(calls).toHaveLength(1);
      clock.now = BEGIN + 10 * MINUTE;
      expect(
        (await probeJira(machine, true, deps)).scopes[0]?.hourlyAllowance,
      ).toBe(120);
      expect(calls).toHaveLength(2);
    });
  });

  it("paces itself by the divided share while the host reads for itself", async () => {
    await fixture(async (dir) => {
      const { deps, clock } = fake(dir);
      await probeJira(machine, true, deps);
      deps.allowance = () => 120;
      clock.now += MINUTE;
      setFallbackCounts({ tracker: 2 });
      try {
        expect(await probeJira(machine, true, deps)).toMatchObject({
          status: "waiting",
          floorSeconds: 1200,
        });
      } finally {
        setFallbackCounts(null);
      }
    });
  });

  it("finds Jira scopes and watched keys in tick data without moving the tick's watermark", async () => {
    await fixture(async (dir) => {
      const { deps, clock, scope } = fake(dir);
      const entries = new Map<string, unknown>();
      const cache: PickupReads = {
        get: <T>(key: string) => (entries.get(key) as T | undefined) ?? null,
        set: (key, value) => {
          entries.set(key, value);
        },
      };
      const configured = parseMachineConfigText(
        `repositories:
  - path: ${scope.paths[0]}
    stages: [pickup]
  - path: ${scope.paths[1]}
    stages: [rearm]
serve:
  - name: Example
    forge: []
    tracker: { jira: served }
`,
        "test.yaml",
      );
      if (!configured.ok) throw new Error(configured.failure.reason);
      const site = "https://example.atlassian.net";
      const section = readSection(
        `issue_tracker: { adapter: jira, team: APP, jira: { site: ${site} } }`,
        "main:.config/jig.yaml",
      );
      if (!section.ok) throw new Error(section.failure.reason);
      for (const [i, path] of scope.paths.entries())
        rememberJiraRepository(
          {
            ...section.value,
            repo: { path, slug: `test/repo-${i}`, defaultBranch: "main" },
          },
          cache,
        );

      const env = {
        JIRA_EMAIL: "operator@example.com",
        JIRA_API_TOKEN: "mock-token",
      };
      const credential = credentialKey(
        "jira",
        `Basic ${Buffer.from("operator@example.com:mock-token").toString("base64")}`,
      );
      const saved = `jira:APP:queue:served:${site}|#native-v1:${credential}`;
      cache.set(saved, {
        version: 1,
        readAt: clock.now,
        fullAt: clock.now,
        since: isoFromMs(clock.now - MINUTE),
        open: [],
        progress: [],
        pool: { "APP-7": null },
      });
      const before = JSON.stringify(cache.get(saved));
      deps.scopes = async () => {
        const found = await jiraProbeScopes(configured.value, cache, env);
        if (!found.ok) throw new Error(found.failure.reason);
        const scopes = found.value.scopes;
        expect(scopes).toHaveLength(1);
        expect(scopes[0]).toMatchObject({
          identities: ["served"],
          project: "APP",
          paths: scope.paths,
          keys: ["APP-7"],
        });
        return ok({
          scopes: scopes.map((found) => ({
            ...found,
            transport: scope.transport,
          })),
          dropped: found.value.dropped,
        });
      };
      const report = await probeJira(configured.value, true, deps);
      expect(report.scopes[0]?.status).toBe("unchanged");
      expect(JSON.stringify(cache.get(saved))).toBe(before);
    });
  });

  it("rejects a saved snapshot with a malformed open entry as unreadable", () => {
    const entries = new Map<string, unknown>();
    const cache: PickupReads = {
      get: <T>(key: string) => (entries.get(key) as T | undefined) ?? null,
      set: (key, value) => {
        entries.set(key, value);
      },
    };
    const site = "https://example.atlassian.net";
    const header = `Basic ${Buffer.from("operator@example.com:mock-token").toString("base64")}`;
    const credential = credentialKey("jira", header);
    entries.set(`jira:APP:queue:served:${site}|#native-v1:${credential}`, {
      version: 1,
      readAt: 1000,
      fullAt: 1000,
      since: isoFromMs(0),
      open: [{ issue: {} }],
      progress: [],
      pool: {},
    });
    const found = cachedNativeProbeKeysResult(
      "jira",
      site,
      "APP",
      credential,
      "served",
      cache,
    );
    expect(found.ok).toBe(false);
    if (!found.ok)
      expect(found.failure.reason).toContain(
        "the saved jira queue for served is invalid",
      );
  });

  it("skips and reports a corrupt saved repository scope while probing a valid one", async () => {
    await fixture(async (dir) => {
      const valid = "/repos/app";
      const corrupt = "/repos/corrupt";
      const configured = parseMachineConfigText(
        `repositories:
  - path: ${valid}
    stages: [pickup]
  - path: ${corrupt}
    stages: [rearm]
serve:
  - name: Example
    forge: []
    tracker: { jira: served }
`,
        "test.yaml",
      );
      if (!configured.ok) throw new Error(configured.failure.reason);
      const site = "https://example.atlassian.net";
      const section = readSection(
        `issue_tracker: { adapter: jira, team: APP, jira: { site: ${site} } }`,
        "main:.config/jig.yaml",
      );
      if (!section.ok) throw new Error(section.failure.reason);
      const entries = new Map<string, unknown>();
      const cache: PickupReads = {
        get: <T>(key: string) => (entries.get(key) as T | undefined) ?? null,
        set: (key, value) => {
          entries.set(key, value);
        },
      };
      rememberJiraRepository(
        {
          ...section.value,
          repo: { path: valid, slug: "test/app", defaultBranch: "main" },
        },
        cache,
      );
      cache.set(`jira-probe-repository:${corrupt}`, {
        site,
        apiBase: null,
        project: 7,
        identity: null,
      });
      const env = {
        JIRA_EMAIL: "operator@example.com",
        JIRA_API_TOKEN: "mock-token",
      };
      const discovered = hasJiraProbeScope(configured.value);
      expect(discovered).toEqual(ok(true));
      const found = await jiraProbeScopes(configured.value, cache, env);
      expect(found.ok).toBe(true);
      if (!found.ok) return;
      expect(found.value.dropped).toEqual([corrupt]);
      expect(found.value.scopes).toHaveLength(1);
      expect(found.value.scopes[0]).toMatchObject({
        paths: [valid],
        project: "APP",
        identities: ["served"],
      });
      const report = await probeJira(configured.value, false, {
        ...liveJiraProbe,
        dir,
        clock: { now: () => BEGIN },
        scopes: async () => found,
        search: async () => false,
        wake: async () => ok("woken"),
        allowance: () => null,
      });
      expect(report.dropped).toEqual([corrupt]);
      expect(report.scopes).toHaveLength(1);
      expect(report.scopes[0]?.paths).toEqual([valid]);
    });
  });

  it("drops a repository with an unreadable saved queue while probing another project", async () => {
    const broken = "/repos/broken";
    const valid = "/repos/app";
    const configured = parseMachineConfigText(
      `repositories:
  - path: ${broken}
    stages: [pickup]
  - path: ${valid}
    stages: [pickup]
serve:
  - name: Example
    forge: []
    tracker: { jira: served }
`,
      "test.yaml",
    );
    if (!configured.ok) throw new Error(configured.failure.reason);
    const site = "https://example.atlassian.net";
    const app = readSection(
      `issue_tracker: { adapter: jira, team: APP, jira: { site: ${site} } }`,
      "main:.config/jig.yaml",
    );
    const ops = readSection(
      `issue_tracker: { adapter: jira, team: OPS, jira: { site: ${site} } }`,
      "main:.config/jig.yaml",
    );
    if (!app.ok) throw new Error(app.failure.reason);
    if (!ops.ok) throw new Error(ops.failure.reason);
    const entries = new Map<string, unknown>();
    const cache: PickupReads = {
      get: <T>(key: string) => (entries.get(key) as T | undefined) ?? null,
      set: (key, value) => {
        entries.set(key, value);
      },
    };
    rememberJiraRepository(
      {
        ...app.value,
        repo: { path: valid, slug: "test/app", defaultBranch: "main" },
      },
      cache,
    );
    rememberJiraRepository(
      {
        ...ops.value,
        repo: { path: broken, slug: "test/broken", defaultBranch: "main" },
      },
      cache,
    );
    const env = {
      JIRA_EMAIL: "operator@example.com",
      JIRA_API_TOKEN: "mock-token",
    };
    const header = `Basic ${Buffer.from("operator@example.com:mock-token").toString("base64")}`;
    const credential = credentialKey("jira", header);
    entries.set(`jira:OPS:queue:served:${site}|#native-v1:${credential}`, {
      version: 1,
      readAt: 1000,
      fullAt: 1000,
      since: isoFromMs(0),
      open: [{ issue: {} }],
      progress: [],
      pool: {},
    });
    const found = await jiraProbeScopes(configured.value, cache, env);
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.value.dropped).toEqual([broken]);
    expect(found.value.droppedReasons).toEqual({
      [broken]: "the saved jira queue for served is invalid",
    });
    expect(found.value.scopes).toHaveLength(1);
    expect(found.value.scopes[0]).toMatchObject({
      paths: [valid],
      project: "APP",
      identities: ["served"],
    });
    const dir = mkdtempSync(join(tmpdir(), "jira-change-probe-"));
    try {
      const report = await probeJira(configured.value, false, {
        ...liveJiraProbe,
        dir,
        clock: { now: () => BEGIN },
        scopes: async () => found,
        search: async () => false,
        wake: async () => ok("woken"),
        allowance: () => null,
      });
      expect(report.dropped).toEqual([broken]);
      expect(report.droppedReasons).toEqual({
        [broken]: "the saved jira queue for served is invalid",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
