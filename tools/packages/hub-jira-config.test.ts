// Scope: the settings of a Jira site: what the Hub accepts and refuses, and
// that a Hub without them keeps the sources, limits and budgets it had.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asksRunningHub } from "../../packages/hub/src/program/bind-source-route.ts";
import { projectLogRecord } from "../../packages/hub/src/core/log-record.ts";
import {
  type BreakerKeyWarning,
  breakerRegistry,
  jiraGovernance,
} from "../../packages/hub/src/program/source-breakers.ts";
import {
  SOURCE_LOG_EVENTS,
  sourceBreakerKeyWarning,
} from "../../packages/hub/src/program/source-log.ts";
import {
  configuredSubjects,
  readSources,
  readSourceSecrets,
  targetRepositoriesOf,
  typedSources,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  CLOUD_ID,
  JIRA_INSTANCE,
  JIRA_TOKEN,
  jiraConfig,
  PROJECT_ID,
} from "./hub-jira-fixture.ts";
import { sourcesConfig } from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function files() {
  const cwd = mkdtempSync(join(tmpdir(), "jig-jira-cfg-"));
  directories.push(cwd);
  const tokenFile = join(cwd, "jira-token");
  writeFileSync(tokenFile, `${JIRA_TOKEN}\n`, { mode: 0o600 });
  return { base: sourcesConfig(cwd), jira: jiraConfig(tokenFile) };
}

test("a Jira site is a source with its projects, its own breaker key and its own address", () => {
  const { base, jira } = files();
  const config = readSources({ ...base, jira });
  const subject = {
    kind: "tracker",
    trackerInstanceId: JIRA_INSTANCE,
    trackerNamespace: PROJECT_ID,
  } as const;
  expect(typedSources(config).map(({ kind }) => kind)).toEqual([
    "github",
    "linear",
    "jira",
  ]);
  expect(configuredSubjects(config)).toContainEqual(subject);
  expect(targetRepositoriesOf(config, subject)).toEqual([
    {
      forgeId: LOCATION.forgeId,
      ownerId: LOCATION.ownerId,
      repoId: "1001",
    },
  ]);
  expect(
    breakerRegistry(config).get(`jira-reads.${CLOUD_ID}`)?.destination,
  ).toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
  const moved = readSources({
    ...base,
    jira: { ...jira, cloudId: "22222222-2222-3333-4444-555555555555" },
  });
  expect(
    breakerRegistry(moved).get(
      "jira-reads.22222222-2222-3333-4444-555555555555",
    )?.destination,
  ).toBe(
    "https://api.atlassian.com/ex/jira/22222222-2222-3333-4444-555555555555",
  );
  // The binding is in the Hub's store, whatever registry Linear has.
  const bind = { action: "bind", positionals: [PROJECT_ID] };
  expect(asksRunningHub(bind, [PROJECT_ID], config)).toBe(true);
});

test("a Hub without a Jira site has no key, source or limit of one", () => {
  const config = readSources(files().base);
  expect(config.jira).toBeUndefined();
  expect(typedSources(config).map(({ kind }) => kind)).toEqual([
    "github",
    "linear",
  ]);
  expect(
    breakerRegistry(config)
      .list()
      .filter(({ key }) => key.startsWith("jira")),
  ).toEqual([]);
  expect(jiraGovernance(config).perHour).toEqual({});
});

test("a token file that others can read is refused, and its token is not told", () => {
  const { base, jira } = files();
  const config = readSources({ ...base, jira });
  readSourceSecrets(config);
  chmodSync(jira.tokenFile, 0o644);
  expect(() => readSourceSecrets(config)).toThrow("insecure-secret-file");
  chmodSync(jira.tokenFile, 0o600);
  writeFileSync(jira.tokenFile, `${JIRA_TOKEN} two words\n`);
  expect(() => readSourceSecrets(config)).toThrow("Invalid source token");
  // The token of a site can come later, so a missing file stops no Hub.
  rmSync(jira.tokenFile);
  expect(() => readSourceSecrets(config)).not.toThrow();
});

const project = { key: "PROJ", repositoryId: "1001" };
for (const [what, change] of Object.entries({
  "a site that is not on Jira Cloud": { site: "https://jira.example.com" },
  "a site with a path": { site: "https://example.atlassian.net/browse" },
  "a cloud ID that changes the address": { cloudId: "../other" },
  "no project": { projects: {} },
  "a project named by its key": { projects: { PROJ: project } },
  "a project key in lower case": {
    projects: { [PROJECT_ID]: { ...project, key: "proj" } },
  },
  "two projects with one key": {
    projects: { [PROJECT_ID]: project, "10002": project },
  },
  "a repository the Hub does not read": {
    projects: { [PROJECT_ID]: { ...project, repositoryId: "9999" } },
  },
  "a pickup label with a space": { pickupLabel: "ready for hub" },
  "a webhook secret": { webhookSecretFiles: ["/run/secret"] },
  "no calls": { callsPerHour: 0 },
}))
  test(`refuses a Jira site with ${what}`, () => {
    const { base, jira } = files();
    expect(() =>
      readSources({ ...base, jira: { ...jira, ...change } }),
    ).toThrow();
  });

test("refuses a registry that would hold the bindings of a Jira site, and a project with a team's ID", () => {
  const { base, jira } = files();
  const [registry] = base.registries;
  expect(() =>
    readSources({
      ...base,
      jira,
      registries: [
        {
          ...registry,
          trackerInstanceIds: [...LOCATION.trackerInstanceIds, JIRA_INSTANCE],
        },
      ],
    }),
  ).toThrow("A registry cannot hold the bindings of a Jira site");
  expect(() =>
    readSources({
      ...base,
      jira,
      linear: { ...base.linear, teamIds: [PROJECT_ID] },
    }),
  ).toThrow("A Jira project has the ID of a Linear team");
});

test("refusing an empty sources object names github, linear and jira", () => {
  expect(() => readSources({})).toThrow(
    "The sources name none of github, linear or jira",
  );
});

test("an explicit unscoped jira-reads breaker setting still lets a Jira Hub start and applies safeCheck", () => {
  const { base, jira } = files();
  const warnings: BreakerKeyWarning[] = [];
  const legacy = readSources({
    ...base,
    jira,
    breakers: [{ key: "jira-reads", safeCheck: false }],
  });
  const registry = breakerRegistry(legacy, (w) => warnings.push(w));
  expect(registry.get(`jira-reads.${CLOUD_ID}`)?.safeCheck).toBe(false);
  expect(warnings).toEqual([
    {
      key: "jira-reads",
      activeKey: `jira-reads.${CLOUD_ID}`,
      applied: true,
    },
  ]);

  // An explicit site-scoped entry takes precedence over the unscoped legacy entry.
  const both = readSources({
    ...base,
    jira,
    breakers: [
      { key: "jira-reads", safeCheck: false },
      { key: `jira-reads.${CLOUD_ID}`, safeCheck: true },
    ],
  });
  expect(breakerRegistry(both).get(`jira-reads.${CLOUD_ID}`)?.safeCheck).toBe(
    true,
  );

  // Without sources.jira, Jira breaker keys are still refused just as on main.
  expect(() =>
    breakerRegistry(
      readSources({
        ...base,
        breakers: [{ key: "jira-reads", safeCheck: false }],
      }),
    ),
  ).toThrow("sources.breakers names a key this Hub does not register");
});

test("changing cloudId with a previous site breaker setting still starts, ignores the stale entry, and warns", () => {
  const { base, jira } = files();
  const nextCloudId = "22222222-2222-3333-4444-555555555555";
  const warnings: BreakerKeyWarning[] = [];
  const moved = readSources({
    ...base,
    jira: { ...jira, cloudId: nextCloudId },
    breakers: [{ key: `jira-reads.${CLOUD_ID}`, safeCheck: false }],
  });
  const registry = breakerRegistry(moved, (w) => warnings.push(w));
  expect(registry.get(`jira-reads.${nextCloudId}`)?.safeCheck).toBe(true);
  expect(warnings).toEqual([
    {
      key: `jira-reads.${CLOUD_ID}`,
      activeKey: `jira-reads.${nextCloudId}`,
      applied: false,
    },
  ]);
  expect(
    projectLogRecord(
      sourceBreakerKeyWarning(warnings[0] as BreakerKeyWarning),
      1_000,
      SOURCE_LOG_EVENTS,
    ),
  ).toEqual({
    droppedFields: 0,
    entry: {
      atMs: 1_000,
      level: "warn",
      event: "hub.source-breaker-key",
      fields: {
        declaredKey: `jira-reads.${CLOUD_ID}`,
        activeKey: `jira-reads.${nextCloudId}`,
        state: "ignored",
      },
    },
  });

  // Malformed Jira breaker keys and unknown keys are still refused.
  expect(() =>
    breakerRegistry(
      readSources({
        ...base,
        jira,
        breakers: [{ key: "jira-reads.bad/key", safeCheck: false }],
      }),
    ),
  ).toThrow("sources.breakers names a key this Hub does not register");
});
