// Scope: when a Jira site counts as readable, whatever the order in which its
// answers come in: a refusal stays until a later answer that the reader could
// use takes it back. The reader runs over a stand-in for `fetch`.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHarness,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import type { LinearIssueSelection } from "../../packages/hub/src/intake/linear-reader.ts";
import { buildJiraSource } from "../../packages/hub/src/program/jira-source.ts";
import { breakerRegistry } from "../../packages/hub/src/program/source-breakers.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import { jiraConfig, PROJECT_ID, status } from "./hub-jira-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { sourcesConfig } from "./hub-sources-fixture.ts";

const PROFILE = "/myself";
const SEARCH = "/search/jql";
const ISSUE = "/issue/20001";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const project = { id: PROJECT_ID, key: "PROJ" };
const GOOD: Readonly<Record<string, () => object>> = {
  [PROFILE]: () => ({ accountId: "5b10:example", timeZone: "UTC" }),
  [SEARCH]: () => ({ issues: [], isLast: true }),
  [ISSUE]: () => ({
    id: "20001",
    fields: { project, status: status("new"), assignee: null },
  }),
};
const refuse = (code: number) => () => Response.json({}, { status: code });

function openSite() {
  const cwd = mkdtempSync(join(tmpdir(), "jig-jira-access-"));
  directories.push(cwd);
  const config = readSources({
    ...sourcesConfig(cwd),
    jira: jiraConfig(join(cwd, "jira-token")),
  });
  const harness = createHarness();
  const governed = { ...harness, registry: breakerRegistry(config) };
  const { clock, budget, store } = harness;
  const state = { token: "token-1" };
  const answers = new Map<string, () => Response | Promise<Response>>();
  const asked: string[] = [];
  const built = buildJiraSource({
    http: {
      clock: { ...clock, sleep: async () => "elapsed" as const },
      budget,
      store,
      requestId: () => uniqueRequestId("repeat"),
      async fetch(url) {
        const path = new URL(url).pathname.replace(/^.*\/rest\/api\/3/, "");
        asked.push(path);
        return await (answers.get(path)?.() ?? Response.json(GOOD[path]?.()));
      },
    },
    governed,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    config,
    token: () => () => state.token,
  });
  const { issues } = built;
  const [reader] = built.readers;
  const [check] = built.checks;
  if (!issues || !reader || !check) throw new HubFixtureError("no Jira site");
  const list = async (selection?: LinearIssueSelection) =>
    (await reader.openIssues(PROJECT_ID, null, undefined, selection)).ok;
  return {
    state,
    answers,
    /** The search for changes, which asks for the profile first. */
    changes: () => list({ sinceMs: 0, throughMs: 1 }),
    /** The sweep of open issues, which only searches. */
    sweep: () => list(),
    isReadable: () => issues.isReadable?.(),
    /** The read of one issue, which Jira answers, and what may follow it. */
    async offersAfterOneIssue() {
      const start = await issues.startOf?.(
        PROJECT_ID,
        "20001",
        AbortSignal.timeout(5_000),
      );
      expect(start).toBe("ready");
      return issues.isReadable?.();
    },
    probe: () =>
      check[1]({
        destination: governed.registry.get(check[0])?.destination ?? "",
        deadline: startDeadline(clock, { allowancesMs: [5_000] }),
      } as Parameters<(typeof check)[1]>[0]),
    /** Hold the next answer of `path` until `release`. */
    async hold(path: string, read: () => Promise<unknown>) {
      const gate = Promise.withResolvers<void>();
      const before = asked.filter((one) => one === path).length;
      answers.set(path, async () => {
        await gate.promise;
        return Response.json(GOOD[path]?.());
      });
      const done = read();
      while (asked.filter((one) => one === path).length === before)
        await Bun.sleep(1);
      answers.delete(path);
      return async () => {
        gate.resolve();
        await done;
      };
    },
  };
}

type Site = ReturnType<typeof openSite>;

/** A site that Jira answers in full. */
async function openReadable() {
  const site = openSite();
  expect(await site.changes()).toBe(true);
  expect(await site.offersAfterOneIssue()).toBe(true);
  return site;
}

/** Jira refuses `path` for one pass over the changes. */
async function refusedOnce(site: Site, path: string, code = 403) {
  site.answers.set(path, refuse(code));
  expect(await site.changes()).toBe(false);
  site.answers.delete(path);
}

for (const path of [PROFILE, SEARCH])
  test(`a read of ${path} from before a refusal does not take it back, a later one does`, async () => {
    const site = await openReadable();
    const release = await site.hold(path, site.changes);
    await refusedOnce(site, path);
    await release();
    expect(await site.offersAfterOneIssue()).toBe(false);
    expect(await site.changes()).toBe(true);
    expect(await site.offersAfterOneIssue()).toBe(true);
  });

test("an answer to a replaced token does not take a refusal back", async () => {
  const site = await openReadable();
  await refusedOnce(site, SEARCH);
  const release = await site.hold(SEARCH, site.sweep);
  site.state.token = "token-2";
  await release();
  expect(await site.offersAfterOneIssue()).toBe(false);
  expect(await site.sweep()).toBe(true);
  expect(await site.offersAfterOneIssue()).toBe(true);
});

test("a late answer to a replaced token does not undo that Jira took the new one", async () => {
  const site = await openReadable();
  const release = await site.hold(SEARCH, site.sweep);
  site.state.token = "token-2";
  expect(await site.offersAfterOneIssue()).toBe(true);
  await release();
  expect(site.isReadable()).toBe(true);
});

for (const [path, name, body] of [
  [PROFILE, "without a time zone", {}],
  [SEARCH, "without a list of issues", {}],
  [SEARCH, "with an issue it does not describe", { issues: [{}] }],
] as const)
  test(`an answer of ${path} ${name} does not take a refusal back`, async () => {
    const site = await openReadable();
    await refusedOnce(site, path);
    site.answers.set(path, () => Response.json(body));
    expect(await site.changes()).toBe(false);
    expect(await site.offersAfterOneIssue()).toBe(false);
    site.answers.delete(path);
    expect(await site.changes()).toBe(true);
    expect(await site.offersAfterOneIssue()).toBe(true);
  });

test("after a start, empty answers do not make the site readable", async () => {
  const site = openSite();
  for (const path of [PROFILE, SEARCH])
    site.answers.set(path, () => Response.json({}));
  expect(await site.changes()).toBe(false);
  expect(await site.sweep()).toBe(false);
  expect(await site.offersAfterOneIssue()).toBe(false);
});

test("an answer from before a refusal of the token does not take it back", async () => {
  const site = await openReadable();
  const release = await site.hold(SEARCH, site.sweep);
  site.answers.set(ISSUE, refuse(401));
  await expect(site.offersAfterOneIssue()).rejects.toThrow();
  site.answers.delete(ISSUE);
  await release();
  expect(site.isReadable()).toBe(false);
  expect(await site.offersAfterOneIssue()).toBe(true);
});

test("a recovery check that Jira refuses counts as a refusal", async () => {
  const site = await openReadable();
  site.answers.set(PROFILE, refuse(403));
  await site.probe();
  expect(await site.offersAfterOneIssue()).toBe(false);
  site.answers.delete(PROFILE);
  // The check asks for the profile and does not look into the answer.
  await site.probe();
  expect(await site.offersAfterOneIssue()).toBe(false);
  expect(await site.changes()).toBe(true);
  expect(await site.offersAfterOneIssue()).toBe(true);
});
