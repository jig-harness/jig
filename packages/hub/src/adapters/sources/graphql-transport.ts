// Scope: how the Hub's trusted readers send a GraphQL query to GitHub or
// Linear. The credential is read again for each query, so the host can
// replace its file while the Hub runs.
import type { Deadline } from "../../core/clock.ts";
import type { ProbeSend, SendResult } from "../../core/governed-call.ts";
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
  readonly probe: (input: { deadline: Deadline }) => Promise<ProbeSend>;
} {
  const { source, key, token } = options;

  const request = (
    query: string,
    variables: Fields,
    deadline: Deadline,
  ): HttpRequest => ({
    key,
    url: GRAPHQL_URL[source],
    authorization: authorization(source, token()),
    headers: {},
    graphql: { query, variables },
    deadline,
  });

  const send: SourceTransport = async ({ query, variables, deadline }) => {
    const answer: SendResult<HttpAnswer> = await sendRead(
      options,
      request(query, variables, deadline),
    );
    if (answer.kind !== "success") return answer;
    const body = fieldsOf(answer.value.body);
    return body === null
      ? { kind: "refused", code: "invalid-reply" }
      : ({ kind: "success", value: body } satisfies SendResult<SourceAnswer>);
  };

  return {
    send,
    async probe({ deadline }) {
      // A recovery check is one request, and is never repeated.
      return probeResult(
        await sendOnce(options, request(PROBE_QUERY[source], {}, deadline)),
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
