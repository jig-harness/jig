// Scope: how the Hub's trusted readers send a GraphQL query to GitHub or
// Linear. The credential is read again for each query, so the host can
// replace its file while the Hub runs.
import type { Deadline } from "../../core/clock.ts";
import type { ProbeSend, SendResult } from "../../core/governed-call.ts";
import {
  COMPARE_OPERATION,
  TREE_OPERATION,
} from "../../intake/github-changed-files.ts";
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
const FIRST_LINEAR_WAIT_MS = 2_000;
const MAX_LINEAR_WAIT_MS = 60_000;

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

export function createGraphqlTransport(options: GraphqlTransportOptions): {
  readonly send: SourceTransport;
  readonly write: SourceTransport;
  readonly probe: (input: { deadline: Deadline }) => Promise<ProbeSend>;
  readonly quotaResetAtMs: () => number | undefined;
} {
  const { source, key, token, clock } = options;
  let resetAtMs = 0;
  let linearBackoffMs = FIRST_LINEAR_WAIT_MS;
  const quotaResetAtMs = () =>
    resetAtMs > 0 && resetAtMs > clock.wallMs() ? resetAtMs : undefined;

  async function sendGraphql(
    send: typeof sendRead,
    request: HttpRequest,
  ): Promise<SendResult<HttpAnswer>> {
    const reset = quotaResetAtMs();
    if (reset !== undefined)
      return { kind: "refused", code: "quota-wait", resetAtMs: reset };
    if (source !== "linear") return await send(options, request);
    const answer = await send(options, request);
    if (answer.kind === "success") linearBackoffMs = FIRST_LINEAR_WAIT_MS;
    if (answer.kind !== "refused" || answer.code !== "quota-wait")
      return answer;
    const now = clock.wallMs();
    const nextReset = answer.resetAtMs ?? now + linearBackoffMs;
    // Readers that were under way together met one refusal, not several.
    if (quotaResetAtMs() === undefined)
      linearBackoffMs = Math.min(linearBackoffMs * 2, MAX_LINEAR_WAIT_MS);
    resetAtMs = Math.max(
      resetAtMs,
      Math.min(nextReset, now + LINEAR_QUOTA_WINDOW_MS),
    );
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
      ...(source === "linear" && { linearBackoffMs }),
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
    const { owner, name, base, head } = variables;
    if (
      source !== "github" ||
      typeof owner !== "string" ||
      typeof name !== "string" ||
      !/^[a-z0-9][a-z0-9-]*$/i.test(owner) ||
      !/^[a-z0-9._-]+$/i.test(name) ||
      name === "." ||
      name === ".." ||
      typeof base !== "string" ||
      typeof head !== "string" ||
      !/^[a-f0-9]{40}$/.test(base) ||
      !/^[a-f0-9]{40}$/.test(head)
    )
      return { kind: "refused", code: "invalid-reply" };
    const answer = await sendRead(options, {
      key,
      budgetKey,
      priority,
      url: `https://api.github.com/repos/${owner}/${name}/${
        operation === TREE_OPERATION
          ? `git/trees/${head}?recursive=1`
          : `compare/${base}...${head}?per_page=1`
      }`,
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
    if (operation === COMPARE_OPERATION || operation === TREE_OPERATION)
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
