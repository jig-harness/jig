// Scope: the reader of one Jira site over a stand-in for `fetch` and for its
// token file, for the tests of when the site counts as readable.
import { join } from "node:path";
import {
  createHarness,
  probeRequest,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import { runProbe } from "../../packages/hub/src/core/governed-call.ts";
import type { LinearIssueSelection } from "../../packages/hub/src/intake/linear-reader.ts";
import type { Fetch } from "../../packages/hub/src/adapters/sources/http.ts";
import { buildJiraSource } from "../../packages/hub/src/program/jira-source.ts";
import { breakerRegistry } from "../../packages/hub/src/program/source-breakers.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { jiraConfig, PROJECT_ID, status } from "./hub-jira-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { sourcesConfig } from "./hub-sources-fixture.ts";

export const PROFILE = "/myself";
export const SEARCH = "/search/jql";
export const ISSUE = "/issue/20001";
export const ISSUE_KEY = "/issue/PROJ-42";
export const PROJECT = `/project/${PROJECT_ID}`;

const project = { id: PROJECT_ID, key: "PROJ" };
/** An answer to each path that the reader can use. */
export const GOOD: Readonly<Record<string, () => object>> = {
  [PROFILE]: () => ({ accountId: "5b10:example", timeZone: "UTC" }),
  [SEARCH]: () => ({ issues: [], isLast: true }),
  [ISSUE]: () => ({
    id: "20001",
    fields: { project, status: status("new"), assignee: null },
  }),
  [PROJECT]: () => project,
};

export const pathOf = (url: string) =>
  new URL(url).pathname.replace(/^.*\/rest\/api\/3/, "");

/** `cwd` is a folder that exists. Nothing is read from it. */
export function openJiraReader(
  cwd: string,
  fetch: Fetch,
  token: () => string | undefined,
) {
  const config = readSources({
    ...sourcesConfig(cwd),
    jira: jiraConfig(join(cwd, "jira-token")),
  });
  const harness = createHarness();
  const governed = { ...harness, registry: breakerRegistry(config) };
  const { clock, budget, store } = harness;
  const built = buildJiraSource({
    http: {
      clock: { ...clock, sleep: async () => "elapsed" as const },
      budget,
      store,
      requestId: () => uniqueRequestId("repeat"),
      fetch,
    },
    governed,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    config,
    token: () => token,
  });
  const { issues } = built;
  const [reader] = built.readers;
  const [check] = built.checks;
  if (!issues?.isReadable || !reader || !check)
    throw new HubFixtureError("no Jira site");
  const [key] = check;
  const { isReadable, startOf, organizationId } = issues;
  const list = async (signal?: AbortSignal, selection?: LinearIssueSelection) =>
    (await reader.openIssues(PROJECT_ID, null, signal, selection)).ok;
  return {
    clock,
    isReadable,
    /** The search for changes, which asks for the profile first. */
    changes: (signal?: AbortSignal) =>
      list(signal, { sinceMs: 0, throughMs: 1 }),
    /** The sweep of open issues, which only searches. */
    sweep: (signal?: AbortSignal) => list(signal),
    /** The list of every issue there is, which only searches too. */
    inventory: async (signal = AbortSignal.timeout(60_000)) =>
      (
        await reader.list(
          trackerPartition(organizationId),
          { kind: "issues", namespace: PROJECT_ID },
          null,
          signal,
        )
      ).ok,
    issue: async (signal = AbortSignal.timeout(60_000)) =>
      await startOf?.(PROJECT_ID, "20001", signal),
    readIssue: (signal = AbortSignal.timeout(60_000)) =>
      reader.read(
        {
          partition: trackerPartition(organizationId),
          target: issueTarget(PROJECT_ID, "20001"),
        },
        signal,
      ),
    issueNumbered: (number = 42, signal = AbortSignal.timeout(60_000)) =>
      reader.issueNumbered(PROJECT_ID, number, signal),
    /** Only the request of the recovery check. */
    probe: () =>
      check[1]({
        destination: governed.registry.get(key)?.destination ?? "",
        deadline: startDeadline(clock, { allowancesMs: [5_000] }),
      }),
    /** The recovery check that closes an open circuit breaker. */
    recover: () => runProbe(governed, probeRequest({ key, send: check[1] })),
  };
}
