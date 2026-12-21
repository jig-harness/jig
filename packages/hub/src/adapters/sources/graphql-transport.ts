// Scope: how the Hub's trusted readers send a GraphQL query to GitHub or
// Linear. The credential is read again for each query, so the host can
// replace its file while the Hub runs.
import type { Deadline } from "../../core/clock.ts";
import type { ProbeSend, SendResult } from "../../core/governed-call.ts";
import {
  COMPARE_OPERATION,
  TREE_OPERATION,
} from "../../intake/github-changed-files.ts";
import { BLOB_OPERATION } from "../../intake/github-repo-icon.ts";
import type { SourceAnswer, SourceTransport } from "../../intake/index.ts";
import { type Fields, fieldsOf } from "../source-bindings/answer-fields.ts";
import {
  type HttpAnswer,
  type HttpOptions,
  type HttpRequest,
  sendOnce,
  sendRead,
} from "./http.ts";

export type SourceName = "github" | "linear";

export const GRAPHQL_URL = {
  github: "https://api.github.com/graphql",
  linear: "https://api.linear.app/graphql",
} as const satisfies Record<SourceName, string>;

/** The cheapest query that shows the source answers this credential. */
const PROBE_QUERY = {
  github: "query JigProbe { rateLimit { cost } }",
  linear: "query JigProbe { organization { id } }",
} as const satisfies Record<SourceName, string>;

const LINEAR_QUOTA_WINDOW_MS = 3_600_000;
const DEFAULT_LINEAR_QUOTA_WAIT_MS = 300_000;

export interface GraphqlTransportOptions extends HttpOptions {
  readonly source: SourceName;
  readonly key: string;
  /** Undefined while the token has ended and is not renewed. */
  readonly token: () => string | undefined;
}

/** Linear takes a personal API key bare, and every other token as a bearer. */
const authorization = (source: SourceName, token: string | undefined) =>
  token === undefined || (source === "linear" && token.startsWith("lin_api_"))
    ? token
    : `Bearer ${token}`;

const SHA_40 = /^[a-f0-9]{40}$/;

function validGithubRepo(
  source: SourceName,
  owner: unknown,
  name: unknown,
): boolean {
  return (
    source === "github" &&
    typeof owner === "string" &&
    typeof name === "string" &&
    /^[a-z0-9][a-z0-9-]*$/i.test(owner) &&
    /^[a-z0-9._-]+$/i.test(name) &&
    name !== "." &&
    name !== ".."
  );
}

function githubFileRoute(
  source: SourceName,
  operation: string,
  variables: Fields,
): string | undefined {
  const { owner, name, base, head, oid } = variables;
  if (!validGithubRepo(source, owner, name)) return undefined;
  if (operation === BLOB_OPERATION) {
    return typeof oid === "string" && SHA_40.test(oid)
      ? `git/blobs/${oid}`
      : undefined;
  }
  if (
    typeof base !== "string" ||
    typeof head !== "string" ||
    !SHA_40.test(base) ||
    !SHA_40.test(head)
  )
    return undefined;
  return operation === TREE_OPERATION
    ? `git/trees/${head}?recursive=1`
    : `compare/${base}...${head}?per_page=1`;
}

export function createGraphqlTransport(options: GraphqlTransportOptions): {
  readonly send: SourceTransport;
  readonly write: SourceTransport;
  readonly probe: (input: { deadline: Deadline }) => Promise<ProbeSend>;
  readonly quotaResetAtMs: () => number | undefined;
} {
  const { source, key, token, clock } = options;
  let resetAtMs = 0;
  const quotaResetAtMs = () =>
    resetAtMs > 0 && resetAtMs > clock.wallMs() ? resetAtMs : undefined;

  async function sendGraphql(
    send: typeof sendRead,
    request: HttpRequest,
  ): Promise<SendResult<HttpAnswer>> {
    const reset = quotaResetAtMs();
    if (reset !== undefined)
      return { kind: "refused", code: "quota-wait", resetAtMs: reset };
    const answer = await send(options, request);
    if (
      source !== "linear" ||
      answer.kind !== "refused" ||
      answer.code !== "quota-wait"
    )
      return answer;
    const now = clock.wallMs();
    const named = answer.resetAtMs ?? 0;
    const nextReset =
      named > now && named <= now + LINEAR_QUOTA_WINDOW_MS
        ? named
        : now + DEFAULT_LINEAR_QUOTA_WAIT_MS;
    resetAtMs = Math.max(resetAtMs, nextReset);
    return { ...answer, resetAtMs };
  }

  const request = (
    query: string,
    variables: Fields,
    deadline: Deadline,
    admission?: Pick<HttpRequest, "budgetKey" | "priority">,
  ): HttpRequest => {
    const initial =
      source === "github" ? authorization(source, token()) : undefined;
    return {
      key,
      url: GRAPHQL_URL[source],
      ...admission,
      get authorization() {
        return source === "linear" ? authorization(source, token()) : initial;
      },
      headers: {},
      graphql: { query, variables },
      deadline,
    };
  };

  const githubFiles: SourceTransport = async ({
    operation,
    variables,
    deadline,
    budgetKey,
    priority,
  }) => {
    const route = githubFileRoute(source, operation, variables);
    if (route === undefined) return { kind: "refused", code: "invalid-reply" };
    const { owner, name } = variables;
    const answer = await sendRead(options, {
      key,
      budgetKey,
      priority,
      url: `https://api.github.com/repos/${String(owner)}/${String(name)}/${route}`,
      authorization: authorization(source, token()),
      headers: {},
      deadline,
    });
    return answer.kind === "success"
      ? { kind: "success", value: { data: answer.value.body } }
      : answer;
  };

  const send: SourceTransport = async ({
    operation,
    query,
    variables,
    deadline,
    budgetKey,
    priority,
  }) => {
    if (
      operation === COMPARE_OPERATION ||
      operation === TREE_OPERATION ||
      operation === BLOB_OPERATION
    )
      return githubFiles({
        operation,
        query,
        variables,
        deadline,
        budgetKey,
        priority,
        destination: GRAPHQL_URL[source],
      });
    return sendOperation(sendRead, {
      operation,
      query,
      variables,
      deadline,
      budgetKey,
      priority,
      destination: GRAPHQL_URL[source],
    });
  };

  const sendOperation = async (
    send: typeof sendRead,
    {
      query,
      variables,
      deadline,
      budgetKey,
      priority,
    }: Parameters<SourceTransport>[0],
  ) => {
    const answer = await sendGraphql(
      send,
      request(query, variables, deadline, { budgetKey, priority }),
    );
    if (answer.kind !== "success") return answer;
    const body = fieldsOf(answer.value.body);
    return body === null
      ? { kind: "refused" as const, code: "invalid-reply" as const }
      : ({ kind: "success", value: body } satisfies SendResult<SourceAnswer>);
  };

  return {
    send,
    write: (request) => sendOperation(sendOnce, request),
    quotaResetAtMs,
    async probe({ deadline }) {
      // A recovery check is one request, and is never repeated.
      return probeResult(
        await sendGraphql(sendOnce, request(PROBE_QUERY[source], {}, deadline)),
      );
    },
  };
}

/** Any answer proves that the source is reachable again. What it refuses is
 * for the next read to meet, with its own gap. */
export function probeResult(answer: SendResult<unknown>): ProbeSend {
  if (answer.kind === "remote-failure")
    return { kind: "remote-failure", cause: answer.cause };
  return answer.kind === "refused" && answer.code === "cancelled"
    ? { kind: "cancelled" }
    : { kind: "success" };
}
