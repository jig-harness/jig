// Scope: what the installed Hub needs to run its intake in a test: source
// secrets and a `sources` configuration, a registry on the fake GitHub that
// binds one repository and one team to it, and a loopback server that answers
// for both source APIs.
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import type { SourceSubject } from "../../packages/hub/src/core/source-bindings/subjects.ts";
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
import { linearIssue, pullData } from "./hub-read-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import {
  attested,
  githubRegistry,
  LOCATION,
  seed,
} from "./source-bindings/github-registry.ts";

export const PRELOAD = join(import.meta.dirname, "hub-sources-preload.ts");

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
const TOKENS = {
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
) =>
  githubDelivery(pullEvent({ repository: repository(REPO_ID), ...overrides }), {
    secret,
  });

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

/** What each source query answers while a source works. */
const ANSWERS: Readonly<Record<string, () => object>> = {
  JigPull: () => repositoryAnswer({ pullRequest: pullData() }),
  JigPulls: () =>
    repositoryAnswer({
      pullRequests: { nodes: [{ number: 7 }], pageInfo: noMore },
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
};

async function bind(
  registry: ReturnType<typeof githubRegistry>,
  instanceId: string,
  readme = "Source bindings.\n",
) {
  seed(registry.repository, [{ "README.md": readme }]);
  const bindings = createSourceBindings({
    store: registry.store({ as: "admin" }),
    location: LOCATION,
    nowMs: registry.clock.nowMs,
  });
  const forgeId = LOCATION.forgeId;
  const subjects: SourceSubject[] = [
    {
      kind: "repository",
      forgeId,
      ownerId: LOCATION.ownerId,
      repoId: String(REPO_ID),
    },
    {
      kind: "tracker",
      trackerInstanceId: WORKSPACE,
      trackerNamespace: TEAM,
    },
  ];
  for (const subject of subjects) {
    const bound = await bindings.activate(subject, {
      instanceId,
      unresolvedSends: 0,
    });
    if (isRefusal(bound)) throw new HubFixtureError(bound.reason);
  }
}

/** Both source APIs on loopback, with the registry bound to `instanceId`. */
export async function openSources(instanceId: string) {
  const registry = githubRegistry();
  await bind(registry, instanceId);
  const asked: string[] = [];
  const state = { down: false };
  const deliveries: {
    id: number;
    guid: string;
    delivered_at: string;
    redelivery: boolean;
    status: string;
    status_code: number | null;
    repository_id?: number;
  }[] = [];
  const redeliveredIds: number[] = [];
  let onRedeliver: ((deliveryId: number) => Promise<void> | void) | undefined;

  async function deliveryLogReply(
    method: string,
    route: string,
  ): Promise<Response | undefined> {
    if (route === "app/hook/deliveries") {
      return state.down
        ? new Response("unavailable", { status: 503 })
        : Response.json(deliveries);
    }
    const redeliverMatch = /^app\/hook\/deliveries\/(\d+)\/attempts$/.exec(
      route,
    );
    if (method !== "POST" || !redeliverMatch) return undefined;
    if (state.down) return new Response("unavailable", { status: 503 });
    const deliveryId = Number(redeliverMatch[1]);
    redeliveredIds.push(deliveryId);
    await onRedeliver?.(deliveryId);
    return new Response(null, { status: 202 });
  }

  async function answer(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const [, host = "", ...path] = pathname.split("/");
    const token = request.headers.get("authorization");
    const body = await request.text();
    const route = path.join("/");
    const source = host === "api.linear.app" ? "linear" : "github";
    if (route === "rate_limit") return Response.json({});
    if (token === `Bearer ${TOKENS.registry}` || token === "Bearer admin")
      return await registry.fake.fetch(`https://${host}/${route}${search}`, {
        method: request.method,
        headers: { authorization: token },
        ...(body === "" ? {} : { body }),
      });
    if (token !== `Bearer ${TOKENS[source]}`)
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (source === "github") {
      const logReply = await deliveryLogReply(request.method, route);
      if (logReply !== undefined) return logReply;
    }
    const operation = /^query (\w+)/.exec(JSON.parse(body).query)?.[1] ?? "";
    asked.push(operation);
    if (state.down) return new Response("unavailable", { status: 503 });
    return Response.json(ANSWERS[operation]?.() ?? { data: null });
  }

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  return {
    registry,
    /** Replace the registry's branch by another history that binds the same. */
    rewrite: () => bind(registry, instanceId, "Another history.\n"),
    /** The source queries so far, by operation name. */
    asked,
    deliveries,
    redeliveredIds,
    setOnRedeliver(
      handler: ((deliveryId: number) => Promise<void> | void) | undefined,
    ) {
      onRedeliver = handler;
    },
    state,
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
