// Scope: GitHub for a Team load run: many repositories of one owner, each with
// its own open issues, whose changes a test makes and signs as deliveries.
import { createSourceBindings } from "../../../packages/hub/src/core/source-bindings/service.ts";
import { isRefusal } from "../../../packages/hub/src/core/source-bindings/refusals.ts";
import { githubDelivery } from "../hub-intake-fixture.ts";
import { issueData } from "../hub-read-fixture.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import {
  logIn,
  openSources,
  SECRETS,
  sourcesConfig,
  TOKENS,
} from "../hub-sources-fixture.ts";
import type { Program } from "../hub-program-install.ts";
import { LOCATION } from "../source-bindings/github-registry.ts";
import type { Profile } from "./profile.ts";

const FIRST_ID = 3001;
/** What one GitHub App may ask in an hour at most. */
const CALLS_PER_HOUR = 12_500;
const BASE = "b".repeat(40);
const noMore = { hasNextPage: false, endCursor: null };

export interface Repository {
  readonly id: number;
  readonly name: string;
  readonly slug: string;
}

interface Issue {
  readonly repository: Repository;
  readonly number: number;
  revision: number;
  updatedAtMs: number;
}

/** A change as the source made it, and when. */
export interface Change {
  readonly title: string;
  readonly madeAt: number;
}

const titleOf = ({ number, revision }: Issue) =>
  `Load ${number} revision ${revision}.`;

/** Every issue title of a run that a text holds. */
export const titlesIn = (text: string): string[] =>
  text.match(/Load \d+ revision \d+\./g) ?? [];

const instant = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toString({
    smallestUnit: "second",
  });

export async function openTeamSources(program: Program, profile: Profile) {
  const { config, cwd, clock } = program;
  const repositories = Array.from({ length: profile.repositories }, (_, at) => {
    const name = `load-${String(at + 1).padStart(2, "0")}`;
    return { id: FIRST_ID + at, name, slug: `${LOCATION.owner}/${name}` };
  });
  const startedAtMs = clock.now();
  // Numbers are unique across the run, so a title names one issue.
  const issues = repositories.flatMap((repository, at) =>
    Array.from(
      { length: profile.issuesEach },
      (_, n): Issue => ({
        repository,
        number: (at + 1) * 100 + n + 1,
        revision: 0,
        updatedAtMs: startedAtMs - 3_600_000,
      }),
    ),
  );
  const apis = await openSources(config.instanceId, undefined, {
    unmanaged: repositories.map(({ id }) => String(id)),
  });
  const bindings = createSourceBindings({
    store: apis.registry.store({ as: "admin" }),
    location: LOCATION,
    nowMs: apis.registry.clock.nowMs,
  });
  for (const { id } of repositories) {
    const bound = await bindings.activate(
      {
        kind: "repository",
        forgeId: LOCATION.forgeId,
        ownerId: LOCATION.ownerId,
        repoId: String(id),
      },
      { instanceId: config.instanceId, unresolvedSends: 0 },
    );
    if (isRefusal(bound)) throw new HubFixtureError(bound.reason);
  }

  /** How often the Hub asked each query, and the queries nothing answers. */
  const calls = new Map<string, number>();
  const unanswered = new Set<string>();
  /** When a read first told of a title, on this process's own clock. */
  const readAt = new Map<string, number>();

  const shown = (issue: Issue) => {
    const title = titleOf(issue);
    if (!readAt.has(title)) readAt.set(title, performance.now());
    return issueData({
      number: issue.number,
      title,
      url: `https://github.com/${issue.repository.slug}/issues/${issue.number}`,
      updatedAt: instant(issue.updatedAtMs),
    });
  };

  function fieldsOf(
    operation: string,
    repository: Repository,
    number: number | undefined,
    query: string,
  ): object | undefined {
    const mine = issues.filter((issue) => issue.repository === repository);
    switch (operation) {
      case "JigIssue": {
        const issue = mine.find((each) => each.number === number);
        return { issue: issue ? shown(issue) : null, priorityPolicy: null };
      }
      case "JigIssues":
      case "JigRepairIssues":
      case "JigOpenIssues":
        return {
          defaultBranchRef: { name: "main", target: { oid: BASE } },
          ref: null,
          priorityPolicy: null,
          issues: { nodes: mine.map(shown), pageInfo: noMore },
        };
      case "JigPulls":
      case "JigOpenPulls":
        return { pullRequests: { nodes: [], pageInfo: noMore } };
      case "JigBase":
        return {
          defaultBranchRef: { name: "main", target: { oid: BASE } },
          ref: null,
          priorityPolicy: null,
        };
      case "JigRepoIcon":
        // No repository has an icon at any of the paths the query names.
        return Object.fromEntries(
          [...query.matchAll(/\b(config|p\d+): object\(/g)].map(
            ([, alias = ""]) => [alias, null],
          ),
        );
      default:
        return undefined;
    }
  }

  apis.state.app = async (request) => {
    const isQuery =
      request.method === "POST" &&
      new URL(request.url).pathname === "/api.github.com/graphql" &&
      request.headers.get("authorization") === `Bearer ${TOKENS.github}`;
    if (!isQuery) return undefined;
    const { query, variables } = (await request.clone().json()) as {
      query: string;
      variables?: { name?: string; number?: number };
    };
    const operation = /^query (\w+)/.exec(query)?.[1] ?? "";
    calls.set(operation, (calls.get(operation) ?? 0) + 1);
    const repository = repositories.find(
      ({ name }) => name === variables?.name,
    );
    const fields =
      repository && fieldsOf(operation, repository, variables?.number, query);
    if (!repository || !fields) {
      unanswered.add(operation);
      return Response.json({ data: null });
    }
    return Response.json({
      data: {
        repository: {
          databaseId: repository.id,
          nameWithOwner: repository.slug,
          owner: { databaseId: Number(LOCATION.ownerId) },
          ...fields,
        },
      },
    });
  };

  const { linear: _linear, ...sources } = sourcesConfig(cwd, apis.registry);
  const overrides = {
    ...logIn(config),
    sources: {
      ...sources,
      github: {
        ...sources.github,
        callsPerHour: CALLS_PER_HOUR,
        repositories: repositories.map(({ id, name }) => ({
          owner: LOCATION.owner,
          ownerId: LOCATION.ownerId,
          name,
          repositoryId: String(id),
        })),
      },
    },
  };

  return {
    repositories,
    issues,
    calls,
    unanswered,
    readAt,
    overrides,
    start: { ...apis.start, overrides },
    /** Someone edits an issue at the source, which sends one delivery. */
    edit(at: number) {
      const issue = issues[at % issues.length];
      if (!issue) throw new HubFixtureError("a load run needs issues");
      issue.revision += 1;
      // The source writes whole seconds, and an edit moves them on.
      issue.updatedAtMs = Math.max(clock.now(), issue.updatedAtMs + 1_000);
      const { id, name, slug } = issue.repository;
      const [login = ""] = slug.split("/");
      const change: Change = {
        title: titleOf(issue),
        madeAt: performance.now(),
      };
      return {
        change,
        delivery: githubDelivery(
          {
            action: "edited",
            issue: {
              number: issue.number,
              updated_at: instant(issue.updatedAtMs),
            },
            repository: {
              id,
              name,
              full_name: slug,
              owner: { id: Number(LOCATION.ownerId), login },
            },
          },
          {
            secret: SECRETS.github[0],
            deliveryId: crypto.randomUUID(),
            event: "issues",
          },
        ),
      };
    },
    /** The title each issue has at the source now. */
    titles: () => issues.map(titleOf),
    [Symbol.asyncDispose]: () => apis[Symbol.asyncDispose](),
  };
}

export type TeamSources = Awaited<ReturnType<typeof openTeamSources>>;
