import { PULL_CHECK_REPLAY_OPERATION } from "@jig/protocol/merge-readiness";
import { MERGEABILITY_OPERATION } from "../../intake/github-base-mergeability.ts";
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
import {
  GITHUB_LOGIN,
  PERMISSION_OPERATION,
} from "../../intake/github-review-permission.ts";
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

function restPath({
  operation,
  variables,
}: Pick<Parameters<SourceTransport>[0], "operation" | "variables">) {
  const { owner, name, repositoryId, login, base, head, oid } = variables;
  // Use GitHub's numeric route so a name change cannot retarget the lookup.
  if (operation === PERMISSION_OPERATION)
    return typeof repositoryId === "string" &&
      /^[1-9]\d{0,127}$/.test(repositoryId) &&
      typeof login === "string" &&
      GITHUB_LOGIN.test(login)
      ? `/repositories/${repositoryId}/collaborators/${login}/permission`
      : undefined;
  if (
    typeof owner !== "string" ||
    typeof name !== "string" ||
    !/^[a-z0-9][a-z0-9-]*$/i.test(owner) ||
    !/^[a-z0-9._-]+$/i.test(name) ||
    name === "." ||
    name === ".."
  )
    return undefined;
  const repo = `/repos/${owner}/${name}`;
  if (operation === BLOB_OPERATION)
    return typeof oid === "string" && /^[a-f0-9]{40}$/.test(oid)
      ? `${repo}/git/blobs/${oid}`
      : undefined;
  if (
    typeof base !== "string" ||
    typeof head !== "string" ||
    !/^[a-f0-9]{40}$/.test(base) ||
    !/^[a-f0-9]{40}$/.test(head)
  )
    return undefined;
  return operation === TREE_OPERATION
    ? `${repo}/git/trees/${head}?recursive=1`
    : `${repo}/compare/${base}...${head}?per_page=1`;
}

/** A GitHub pull can fail by itself while other queries on the same
 * installation still work. The reader splits a failed batch into single reads,
 * and a failed single read puts off only its own pull. Every other operation
 * still opens the shared hold in an outage. */
const PULL_FAULTS: ReadonlyMap<string, "split" | "isolate"> = new Map([
  ["JigPullBatch", "split"],
  ["JigPullReadiness", "isolate"],
  [PULL_CHECK_REPLAY_OPERATION, "isolate"],
]);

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
    admission?: Pick<HttpRequest, "budgetKey" | "priority" | "onSend">,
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

  const githubRest: SourceTransport = async (call) => {
    const { operation, deadline, budgetKey, priority, onSend } = call;
    const path = restPath(call);
    if (source !== "github" || path === undefined)
      return { kind: "refused", code: "invalid-reply" };
    const permission = operation === PERMISSION_OPERATION;
    const request = {
      key,
      budgetKey,
      onSend,
      priority: permission ? false : priority,
      url: `https://api.github.com${path}`,
      authorization: authorization(source, token()),
      headers: {},
      deadline,
    };
    // Permission lookups are optional background work, even during a
    // priority read of a pull. Neither GitHub resource's reserve admits one.
    const wait = permission
      ? options.githubBudget?.wait("graphql", false)
      : undefined;
    if (wait !== undefined) {
      options.onGithubWait?.(request, "graphql", wait);
      return {
        kind: "refused",
        code: "quota-wait",
        resetAtMs: wait,
        unsent: true,
      };
    }
    const answer = permission
      ? await sendOnce(options, { ...request, exactNumbers: true })
      : await sendRead(options, request);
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
    onSend,
  }) => {
    onSend?.(null);
    if (
      operation === COMPARE_OPERATION ||
      operation === TREE_OPERATION ||
      operation === BLOB_OPERATION ||
      operation === PERMISSION_OPERATION
    )
      return githubRest({
        operation,
        query,
        variables,
        deadline,
        budgetKey,
        priority,
        onSend,
        destination: GRAPHQL_URL[source],
      });
    const faults = source === "github" ? PULL_FAULTS.get(operation) : undefined;
    // The owner scheduler budgets each retry in a later slot.
    const send =
      operation === MERGEABILITY_OPERATION
        ? sendOnce
        : (options: HttpOptions, request: HttpRequest) =>
            sendRead(options, request, faults);
    return sendOperation(send, {
      operation,
      query,
      variables,
      deadline,
      budgetKey,
      priority,
      onSend,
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
      onSend,
    }: Parameters<SourceTransport>[0],
  ) => {
    const answer = await sendGraphql(
      send,
      request(query, variables, deadline, { budgetKey, priority, onSend }),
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
