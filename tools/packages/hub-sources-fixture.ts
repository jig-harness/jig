// Scope: what the installed Hub needs to run its intake in a test: source
// secrets and a `sources` configuration, a registry on the fake GitHub that
// binds one repository and one team to it, and a loopback server that answers
// for both source APIs.
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { unmanagedRecordText } from "../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import {
  registryPath,
  type SourceSubject,
} from "../../packages/hub/src/core/source-bindings/subjects.ts";
import { administrationSocket } from "../../packages/hub/src/program/administration-channel.ts";
import { object } from "../../packages/hub/src/server/wire.ts";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  githubDelivery,
  issueEvent,
  linearDelivery,
  pullEvent,
} from "./hub-intake-fixture.ts";
import { issueData, linearIssue, pullData } from "./hub-read-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { frame } from "./hub-viewer-requests.ts";
import {
  attested,
  githubRegistry,
  LOCATION,
  seed,
} from "./source-bindings/github-registry.ts";

export const PRELOAD = join(import.meta.dirname, "hub-sources-preload.ts");
/** The same, with a second between two reads that deliveries ask for. */
export const SOONER_PRELOAD = join(
  import.meta.dirname,
  "hub-sources-sooner-preload.ts",
);

export function webhookHealth(feed: string, token: string) {
  return sendRequest(new URL(feed), {
    path: "/feed/snapshot",
    headers: [
      ["Authorization", `Bearer ${token}`],
      ["X-Jig-Webhook-Refusals", "1"],
    ],
    body: JSON.stringify(frame("viewer.snapshot", { views: ["health"] })),
  });
}

const OWNER = { databaseId: Number(LOCATION.ownerId) };
const REPO_ID = 1001;
const OTHER_REPO_ID = 1002;
const TEAM = "team-1";
const WORKSPACE = LOCATION.trackerInstanceIds[0] ?? "";
export const REPO_PARTITION = repoPartition("github.com", String(REPO_ID));
export const ISSUE_PARTITION = trackerPartition("github.com");
export const LINEAR_PARTITION = trackerPartition(WORKSPACE);

export const SECRETS = {
  github: ["example-forge-secret-new", "example-forge-secret-old"],
  linear: ["example-tracker-secret-new", "example-tracker-secret-old"],
} as const;
export const TOKENS = {
  registry: "reader",
  github: "example-forge-token",
  linear: "example-tracker-token",
} as const;

/** Everything that must never leave the program. */
export const CREDENTIALS = [
  ...SECRETS.github,
  ...SECRETS.linear,
  TOKENS.github,
  TOKENS.linear,
];

const repository = (id: number) => ({
  id,
  name: "sample",
  full_name: "example-owner/sample",
  owner: { id: OWNER.databaseId, login: LOCATION.owner },
});

/** A signed pull request event of the bound repository. */
export const pullDelivery = (
  overrides: Record<string, unknown> = {},
  secret: string = SECRETS.github[0],
  deliveryId = "delivery-1",
) =>
  githubDelivery(pullEvent({ repository: repository(REPO_ID), ...overrides }), {
    secret,
    deliveryId,
  });

/** A signed event about an issue of the bound repository. */
export const issueDelivery = (
  updatedAt = "2026-12-16T10:00:00Z",
  number = 12,
  body = "",
) =>
  githubDelivery(
    {
      action: "edited",
      issue: { number, updated_at: updatedAt, body },
      repository: repository(REPO_ID),
    },
    { secret: SECRETS.github[0], deliveryId: `delivery-issue-${updatedAt}` },
  );

/** At most 60 events of one issue, a second apart, each with a text of one MiB. */
export const longIssueDeliveries = (count: number) =>
  Array.from({ length: count }, (_, n) =>
    issueDelivery(
      `2026-12-16T11:00:${String(n).padStart(2, "0")}Z`,
      12,
      "x".repeat(1024 * 1024),
    ),
  );

/** The same event of a repository this Hub does not read. */
export const foreignDelivery = () =>
  pullDelivery({ repository: repository(OTHER_REPO_ID) });

/** A signed issue event of the bound team, sent now unless told otherwise. */
export const teamDelivery = (
  overrides: Record<string, unknown> = {},
  secret: string = SECRETS.linear[0],
) =>
  linearDelivery(
    issueEvent({
      organizationId: WORKSPACE,
      webhookTimestamp: Temporal.Now.instant().epochMilliseconds,
      data: {
        id: "issue-42",
        teamId: TEAM,
        identifier: "ENG-42",
        updatedAt: "2026-12-16T10:00:00.000Z",
      },
      ...overrides,
    }),
    { secret },
  );

/** The secret files and the `sources` part of the configuration file. */
export function sourcesConfig(
  cwd: string,
  registry = githubRegistry(),
): ReturnType<typeof sources> {
  const file = (name: string, text: string) => {
    const path = join(cwd, name);
    writeFileSync(path, `${text}\n`, { mode: 0o600 });
    return path;
  };
  return sources(file, registry);
}

/** The sources of an operator who names no registry and no token for one. */
export function withoutRegistry(cwd: string) {
  const {
    registries: _registries,
    registryTokenFile: _token,
    ...sources
  } = sourcesConfig(cwd);
  return sources;
}

/** A log in a file, so that no database server is needed. */
export const logIn = ({ databasePath }: { readonly databasePath: string }) => ({
  recoveryLogPath: join(dirname(databasePath), "recovery-log.sqlite"),
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

function sources(
  file: (name: string, text: string) => string,
  registry: ReturnType<typeof githubRegistry>,
) {
  const { provenance: _, ...location } = LOCATION;
  return {
    registries: [
      {
        ...location,
        repositoryId: String(registry.repository.id),
        rulesetAttestations: attested(registry),
      },
    ],
    registryTokenFile: file("registry-token", TOKENS.registry),
    github: {
      webhookSecretFiles: SECRETS.github.map((secret, at) =>
        file(`github-webhook-${at}`, secret),
      ),
      tokenFile: file("github-token", TOKENS.github),
      callsPerHour: 1000,
      repositories: [
        {
          owner: LOCATION.owner,
          ownerId: LOCATION.ownerId,
          name: "sample",
          repositoryId: String(REPO_ID),
        },
      ],
    },
    linear: {
      webhookSecretFiles: SECRETS.linear.map((secret, at) =>
        file(`linear-webhook-${at}`, secret),
      ),
      tokenFile: file("linear-token", TOKENS.linear),
      callsPerHour: 500,
      organizationId: WORKSPACE,
      teamIds: [TEAM],
    },
  };
}

const noMore = { hasNextPage: false, endCursor: null };
const repositoryAnswer = (fields: object) => ({
  data: {
    repository: {
      databaseId: REPO_ID,
      nameWithOwner: "example-owner/sample",
      owner: OWNER,
      ...fields,
    },
  },
});

function requestedPulls(
  query: string,
  aliases: RegExp,
  pull: (number: number) => object | undefined,
) {
  return [...query.matchAll(aliases)].map(([, alias, number]) => {
    const data = object(object(pull(Number(number)))?.data);
    return [String(alias), object(data?.repository)?.pullRequest] as const;
  });
}

function batchAnswer(
  query: string,
  pull: (number: number) => object | undefined,
) {
  const fields = requestedPulls(
    query,
    /(pull\d+): pullRequest\(number: (\d+)\)/g,
    pull,
  );
  return repositoryAnswer(Object.fromEntries(fields));
}

function mergeabilityAnswer(
  query: string,
  pull: (number: number) => object | undefined,
) {
  const pulls = requestedPulls(
    query,
    /(p\d+): pullRequest\(number: (\d+)\)/g,
    pull,
  );
  const fields = pulls.map(([alias, answer]) => {
    const found = object(answer);
    if (!found) return [alias, null];
    const base = object(object(found.baseRef)?.target)?.oid ?? found.baseRefOid;
    return [
      alias,
      {
        number: found.number,
        state: found.state,
        headRefOid: found.headRefOid,
        baseRefName: found.baseRefName,
        baseRefOid: found.baseRefOid,
        mergeable:
          found.mergeable === undefined ? "MERGEABLE" : found.mergeable,
        mergeStateStatus: found.mergeStateStatus,
        baseRef: { target: { oid: base } },
      },
    ];
  });
  const { repository } = repositoryAnswer(Object.fromEntries(fields)).data;
  return { data: { r0: repository } };
}

interface SourceState {
  down: boolean;
  /** Answers for a GitHub App that gives out tokens. */
  app?: (request: Request) => Promise<Response | undefined>;
  /** The fixed token of the tests that a given one stands for now. */
  standsFor: (authorization: string | null) => string | null;
  /** Runs before the registry answers, and may answer in its place. */
  registry?: () => Promise<Response | undefined>;
  /** Answers a REST read made with the token of the GitHub source. */
  rest?: (path: string) => Response | undefined;
  /** What the issue is at its source now, where that is not the sample. */
  issue: Record<string, unknown>;
  pull?: Parameters<typeof pullData>[0];
  /** The head of the default branch, where that is not the sample's. */
  base?: string;
  branches?: Record<string, string>;
}

/** What each source query answers while a source works. */
const ANSWERS: Readonly<
  Record<
    string,
    (state: SourceState, variables: { number?: number; ref?: string }) => object
  >
> = {
  JigPull: ({ pull }) => repositoryAnswer({ pullRequest: pullData(pull) }),
  JigOpenPulls: () =>
    repositoryAnswer({
      pullRequests: { nodes: [{ number: 7 }], pageInfo: noMore },
    }),
  JigPulls: () =>
    repositoryAnswer({
      pullRequests: { nodes: [{ number: 7 }], pageInfo: noMore },
    }),
  JigIssue: ({ issue }) => repositoryAnswer({ issue: issueData(issue) }),
  JigBase: ({ base = pullData().baseRefOid, branches }, { ref }) =>
    repositoryAnswer({
      defaultBranchRef: { name: "main", target: { oid: base } },
      ref:
        ref && branches?.[ref.replace(/^refs\/heads\//, "")]
          ? { target: { oid: branches[ref.replace(/^refs\/heads\//, "")] } }
          : null,
      priorityPolicy: null,
    }),
  JigOpenIssues: ({ issue }) =>
    repositoryAnswer({
      issues: {
        nodes: [issueData(issue)],
        pageInfo: noMore,
      },
    }),
  JigRepairIssues: ({ issue }) =>
    repositoryAnswer({
      issues: { nodes: [issueData(issue)], pageInfo: noMore },
    }),
  JigIssues: () =>
    repositoryAnswer({ issues: { nodes: [], pageInfo: noMore } }),
  JigCommit: () =>
    repositoryAnswer({
      object: {
        __typename: "Commit",
        oid: pullData().headRefOid,
        statusCheckRollup: null,
      },
    }),
  JigLinearIssue: () => ({
    data: {
      organization: { id: WORKSPACE },
      team: { id: TEAM, issues: { nodes: [linearIssue()] } },
      issues: { nodes: [linearIssue()] },
    },
  }),
  JigLinearIssues: () => ({
    data: {
      organization: { id: WORKSPACE },
      team: {
        id: TEAM,
        issues: { nodes: [{ id: "issue-42" }], pageInfo: noMore },
      },
    },
  }),
  JigLinearOpenIssues: () => ({
    data: {
      organization: { id: WORKSPACE },
      team: {
        id: TEAM,
        issues: { nodes: [], pageInfo: noMore },
      },
    },
  }),
};

const REPOSITORY = {
  kind: "repository",
  forgeId: LOCATION.forgeId,
  ownerId: LOCATION.ownerId,
  repoId: String(REPO_ID),
} as const satisfies SourceSubject;
const TEAM_ISSUES: SourceSubject = {
  kind: "tracker",
  trackerInstanceId: WORKSPACE,
  trackerNamespace: TEAM,
};

const ownerOf = (registry: ReturnType<typeof githubRegistry>) =>
  createSourceBindings({
    store: registry.store({ as: "admin" }),
    location: LOCATION,
    nowMs: registry.clock.nowMs,
  });

async function bind(
  registry: ReturnType<typeof githubRegistry>,
  instanceId: string,
  readme = "Source bindings.\n",
  unmanaged: readonly string[] = [],
) {
  const records = await Promise.all(
    unmanaged.map(
      async (repoId) =>
        [
          await registryPath({ ...REPOSITORY, repoId }),
          unmanagedRecordText(),
        ] as const,
    ),
  );
  seed(registry.repository, [
    {
      "README.md": readme,
      [await registryPath(REPOSITORY)]: unmanagedRecordText(),
      ...Object.fromEntries(records),
    },
  ]);
  const bindings = ownerOf(registry);
  for (const subject of [REPOSITORY, TEAM_ISSUES]) {
    const bound = await bindings.activate(subject, {
      instanceId,
      unresolvedSends: 0,
      ...(subject.kind === "tracker"
        ? {
            trackerBinding: {
              targetRepository: {
                forgeId: LOCATION.forgeId,
                ownerId: LOCATION.ownerId,
                repoId: String(REPO_ID),
              },
              namespaceKey: "ENG",
              namespaceName: "Engineering",
            },
          }
        : {}),
    });
    if (isRefusal(bound)) throw new HubFixtureError(bound.reason);
  }
}

/** Both source APIs on loopback, with the registry bound to `instanceId`. */
export async function openSources(
  instanceId: string,
  appLog?: (request: Request) => Promise<Response> | Response,
  {
    bound = true,
    unmanaged = [],
  }: {
    bound?: boolean;
    /** More repositories that the registry has a record of, bound to nobody. */
    unmanaged?: readonly string[];
  } = {},
) {
  const registry = githubRegistry();
  if (bound) await bind(registry, instanceId, undefined, unmanaged);
  else seed(registry.repository, [{ "README.md": "Source bindings.\n" }]);
  const asked: string[] = [];
  const refused: string[] = [];
  const state: SourceState = {
    down: false,
    issue: {},
    standsFor: (authorization) => authorization,
  };
  const answers = { ...ANSWERS };

  function sourceAnswer(
    operation: string,
    query: string,
    variables: Parameters<(typeof ANSWERS)[string]>[1],
  ) {
    if (operation === "JigPullBatch")
      return batchAnswer(query, (number) =>
        answers.JigPullReadiness?.(state, { number }),
      );
    if (operation === "JigBaseMergeability")
      return mergeabilityAnswer(query, (number) =>
        (answers.JigPullReadiness ?? answers.JigPull)?.(state, { number }),
      );
    return answers[operation]?.(state, variables) ?? { data: null };
  }

  /** Refuse a request for its credential. It need not be a query, so its body
   * is not parsed. */
  function refuse(body: string): Response {
    const operation = /"query":"query (\w+)/.exec(body)?.[1];
    if (operation !== undefined) refused.push(operation);
    return Response.json({ message: "Bad credentials" }, { status: 401 });
  }

  async function answer(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const [, host = "", ...path] = pathname.split("/");
    const token = state.standsFor(request.headers.get("authorization"));
    const body = await request.text();
    const source = host === "api.linear.app" ? "linear" : "github";
    if (path.join("/") === "rate_limit") return Response.json({});
    if (token === `Bearer ${TOKENS.registry}`) {
      const instead = await state.registry?.();
      if (instead) return instead;
    }
    if (token === `Bearer ${TOKENS.registry}` || token === "Bearer admin")
      return await registry.fake.fetch(
        `https://${host}/${path.join("/")}${search}`,
        {
          method: request.method,
          headers: { authorization: token },
          ...(body === "" ? {} : { body }),
        },
      );
    if (token !== `Bearer ${TOKENS[source]}`) return refuse(body);
    if (request.method === "GET")
      return state.rest?.(path.join("/")) ?? Response.json({});
    const { query, variables } = JSON.parse(body);
    const operation = /^query (\w+)/.exec(query)?.[1] ?? "";
    asked.push(operation);
    if (state.down) return new Response("unavailable", { status: 503 });
    return Response.json(sourceAnswer(operation, query, variables));
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      (await state.app?.(request)) ??
      (appLog &&
      new URL(request.url).pathname.startsWith(
        "/api.github.com/app/hook/deliveries",
      )
        ? await appLog(request)
        : await answer(request)),
  });
  /** What the follow-up of a merge reads of the review threads. */
  const showThreads = (
    read: (number: number) => Record<string, unknown> | undefined,
  ) => {
    answers.JigFollowupThreads = (_state, { number = 0 }) => {
      const pull = read(number);
      return repositoryAnswer({
        pullRequest: pull && {
          number,
          merged: pull.state === "MERGED",
          mergeCommit: pull.mergeCommit,
          reviewThreads: pull.followupThreads ?? {
            nodes: [],
            totalCount: 0,
            pageInfo: noMore,
          },
        },
      });
    };
  };
  return {
    registry,
    /** What each source query is answered with, by operation name. */
    answers,
    /** The owner moves the repository to another Hub, and leaves the team. */
    async moveRepository() {
      const moved = await ownerOf(registry).transfer(REPOSITORY, {
        fromInstanceId: instanceId,
        toInstanceId: "another-hub",
        expectedGeneration: 1,
        drained: true,
        unresolvedSends: 0,
      });
      if (isRefusal(moved)) throw new HubFixtureError(moved.reason);
    },
    /** Replace the registry's branch by another history that binds the same. */
    rewrite: () => bind(registry, instanceId, "Another history.\n"),
    /** The source queries so far, by operation name. */
    asked,
    /** The source queries refused for their credential, by operation name. */
    refused,
    state,
    /** What GitHub says of each pull request, beside the sample's fields. Only
     * the open ones are listed. */
    showPulls(
      read: (number: number) => Record<string, unknown> | undefined,
      open: () => readonly number[],
    ) {
      answers.JigPullReadiness = (_state, { number = 0 }) => {
        const found = read(number);
        if (!found) return repositoryAnswer({ pullRequest: null });
        const pull = pullData({ number, ...found });
        const baseRef = { target: { oid: pull.baseRefOid, file: null } };
        return repositoryAnswer({ pullRequest: { ...pull, baseRef } });
      };
      showThreads(read);
      answers.JigPulls = () =>
        repositoryAnswer({
          pullRequests: {
            nodes: open().map((number) => ({ number })),
            pageInfo: noMore,
          },
        });
    },
    /** What GitHub says of one pull request, beside the sample's fields. */
    showPull(read: () => Parameters<typeof pullData>[0] & { number: number }) {
      const policy = {
        __typename: "Blob",
        oid: "c".repeat(40),
        text: "ci:\n  required_checks: [gates]\n",
        isTruncated: false,
      };
      showThreads(() => pullData(read()));
      // What the Hub reads before it knows that it looks after it.
      answers.JigPull = () =>
        repositoryAnswer({ pullRequest: pullData(read()) });
      answers.JigPullReadiness = () => {
        const pull = pullData(read());
        return repositoryAnswer({
          pullRequest: {
            ...pull,
            baseRef: {
              target: { oid: pull.baseRefOid, file: { object: policy } },
            },
          },
        });
      };
      answers.JigPulls = () =>
        repositoryAnswer({
          pullRequests: {
            nodes: [{ number: read().number }],
            pageInfo: noMore,
          },
        });
    },
    /** The issues that are open at GitHub from now on. */
    open(issues: readonly Parameters<typeof issueData>[0][]) {
      const all = issues.map(issueData);
      answers.JigOpenIssues = () =>
        repositoryAnswer({ issues: { nodes: all, pageInfo: noMore } });
      answers.JigRepairIssues = answers.JigOpenIssues;
      answers.JigIssue = (_state, { number }) =>
        repositoryAnswer({
          issue: all.find((issue) => issue.number === number) ?? null,
        });
    },
    /** The pulls that are open at GitHub from now on. */
    openPulls(numbers: readonly number[]) {
      const nodes = numbers.map((number) => ({ number }));
      answers.JigOpenPulls = () =>
        repositoryAnswer({ pullRequests: { nodes, pageInfo: noMore } });
    },
    start: {
      preload: PRELOAD,
      env: { JIG_TEST_SOURCES_URL: server.url.href },
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

/** What the running Hub has written, read beside it. */
export function readHub<Value>(
  databasePath: string,
  read: (db: Database) => Value,
): Value {
  using db = new Database(databasePath, { readonly: true });
  return read(db);
}

/** Look again until the Hub has done what `check` waits for. */
export async function until<Value>(
  what: string,
  check: () => Value | undefined | false,
  deadlineMs = 25_000,
): Promise<Value> {
  const end = performance.now() + deadlineMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (performance.now() > end)
      throw new HubFixtureError(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

/** What the running Hub answers. The command line reads a named registry itself. */
export async function runningList(databasePath: string) {
  const answer = await fetch("http://administration/", {
    unix: administrationSocket(databasePath),
    method: "POST",
    body: JSON.stringify({
      command: "bind-source-list",
      instanceId: "hub",
      actor: "operator",
    }),
  });
  return (
    (await answer.json()) as {
      value: {
        source: string;
        state: string;
        bindings: string;
        otherHub?: string;
      }[];
    }
  ).value;
}
