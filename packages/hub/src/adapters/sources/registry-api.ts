// Scope: how the Hub's programs reach a source-binding registry on GitHub. Each
// request is a governed call of its own. The running Hub only verifies bindings
// here: a write is refused before anything is sent, whatever the token may do.
// Only the operator's command that carries bindings over may write, and none of
// its writes is sent twice.
import { WORK_DIFF_BYTES } from "@jig/protocol/work-diff";
import { parsePullDiff, type PullDiffTarget } from "./pull-diff.ts";
import { type Deadline, startDeadline } from "../../core/clock.ts";
import {
  type GovernedDependencies,
  governedCall,
  type ProbeSend,
} from "../../core/governed-call.ts";
import { fieldsOf } from "../source-bindings/answer-fields.ts";
import type {
  CallFailure,
  GitHubApi,
} from "../source-bindings/github-calls.ts";
import { probeResult } from "./graphql-transport.ts";
import {
  errorsOf,
  type Fetch,
  type HttpAnswer,
  type HttpOptions,
  type HttpRequest,
  onCurrentCredential,
  sendOnce,
  sendRead,
} from "./http.ts";

const ORIGIN = "https://api.github.com";
/** The longest one request may take, whatever its caller still has. */
const REQUEST_MS = 10_000;
const MAX_PAGES = 20;

export interface RegistryApiOptions extends HttpOptions {
  readonly governed: GovernedDependencies;
  readonly key: string;
  readonly priority?: boolean;
  readonly budgetKey?: string;
  /** Undefined while the token has ended and is not renewed. */
  readonly token: () => string | undefined;
  /** Allow what adds a commit to the registry. */
  readonly writes?: true;
}

type Bounds =
  | Parameters<GitHubApi["rest"]>[0]
  | Parameters<GitHubApi["graphql"]>[0];
type Called<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: CallFailure };

const failed = (code: string, reason: string) =>
  ({ ok: false, failure: { code, reason } }) as const;

/** The routes that create a Git object, which no branch holds yet. */
const GIT_OBJECT = /^repos\/[^/]+\/[^/]+\/git\/(?:trees|commits)$/;

const READ_ONLY = failed("invalid", "the Hub only reads the registry");

/** The classes the registry adapter tells apart, by the governed call's code. */
const CLASS: Readonly<Record<string, string>> = {
  "access-missing": "unauthorized",
  "budget-exhausted": "rate-limited",
  "quota-wait": "rate-limited",
};

/** The next page a `Link` header names: null after the last one, undefined when
 * the header names one that is not on GitHub's own API. */
export function nextPage(headers: Headers): string | null | undefined {
  const next = (headers.get("link") ?? "")
    .split(",")
    .find((link) => link.includes('rel="next"'));
  if (next === undefined) return null;
  const url = next.slice(next.indexOf("<") + 1, next.indexOf(">"));
  return url.startsWith(`${ORIGIN}/`) ? url : undefined;
}

export function createRegistryApi(given: RegistryApiOptions): {
  readonly api: GitHubApi;
  readonly pullDiff: (
    target: PullDiffTarget,
    bounds: Pick<Bounds, "signal" | "deadlineAt">,
  ) => Promise<ReturnType<typeof parsePullDiff>>;
  readonly probe: (input: { deadline: Deadline }) => Promise<ProbeSend>;
} {
  const options = onCurrentCredential(given, () => {
    const bearer = given.token();
    return bearer && `Bearer ${bearer}`;
  });
  const { governed, key, token, requestId } = options;

  type Sent = Pick<HttpRequest, "graphql" | "write" | "rawBytes">;

  /** What a request may send: nothing for a read, and a Git object for a
   * caller that writes. Any other request may not be sent. */
  const sendable = (
    method: string,
    path: string,
    body: Sent["write"],
  ): Sent | undefined => {
    if (method === "GET" && body === undefined) return {};
    return options.writes && method === "POST" && body && GIT_OBJECT.test(path)
      ? { write: body }
      : undefined;
  };

  const request = (
    url: string,
    deadline: Deadline,
    sent: Sent = {},
  ): HttpRequest => {
    const bearer = token();
    return {
      key,
      priority: options.priority,
      budgetKey: options.budgetKey,
      url,
      authorization: bearer && `Bearer ${bearer}`,
      headers: {
        Accept:
          sent.rawBytes === undefined
            ? "application/vnd.github+json"
            : "application/vnd.github.diff",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...sent,
      deadline,
    };
  };

  async function call(
    url: string,
    { signal, deadlineAt }: Pick<Bounds, "signal" | "deadlineAt">,
    sent: Sent = {},
    send: typeof sendRead = sendRead,
  ): Promise<Called<HttpAnswer>> {
    let status = 0;
    const noting: Fetch = async (address, init) => {
      const response = await options.fetch(address, init);
      ({ status } = response);
      return response;
    };
    const outcome = await governedCall<HttpAnswer>(governed, {
      key,
      budgetKey: options.budgetKey,
      cost: 1,
      deadline: startDeadline(governed.clock, {
        allowancesMs: [REQUEST_MS],
        wallDeadlineMs: deadlineAt,
        signal,
      }),
      requestId: requestId(),
      send: ({ deadline }) =>
        send({ ...options, fetch: noting }, request(url, deadline, sent)),
    });
    if (outcome.ok) return outcome;
    const { code } = outcome.failure;
    // GitHub hides what a credential may not see behind the same answer.
    return failed(
      code === "access-missing" && status === 404
        ? "not-found"
        : (CLASS[code] ?? code),
      `the registry read ended: ${code}`,
    );
  }

  const api: GitHubApi = {
    async graphql({ query, variables, ...bounds }) {
      const isRead = /^\s*query\b/.test(query);
      if (!isRead && !options.writes) return READ_ONLY;
      const answer = await call(
        `${ORIGIN}/graphql`,
        bounds,
        { graphql: { query, variables } },
        isRead ? sendRead : sendOnce,
      );
      if (!answer.ok) return answer;
      const errors = errorsOf(answer.value.body);
      if (errors.length > 0)
        return failed(
          errors.every((type) => type === "NOT_FOUND")
            ? "not-found"
            : "invalid",
          "the registry answer carries errors",
        );
      return { ok: true, value: fieldsOf(answer.value.body)?.data ?? null };
    },
    async rest({ method = "GET", path, body, ...bounds }) {
      const sent = sendable(method, path, body);
      if (!sent) return READ_ONLY;
      const answer = await call(
        `${ORIGIN}/${path}`,
        bounds,
        sent,
        sent.write ? sendOnce : sendRead,
      );
      return answer.ok
        ? { ok: true, value: { body: JSON.stringify(answer.value.body) } }
        : answer;
    },
    async pages({ path, ...bounds }) {
      const items: unknown[] = [];
      let url: string | null = `${ORIGIN}/${path}`;
      for (let page = 0; page < MAX_PAGES && url !== null; page += 1) {
        const answer: Called<HttpAnswer> = await call(url, bounds);
        if (!answer.ok) return answer;
        const { headers, body } = answer.value;
        if (!Array.isArray(body))
          return failed("invalid", "the registry answer is no list");
        items.push(...body);
        const next = nextPage(headers);
        if (next === undefined)
          return failed("invalid", "the registry list goes on elsewhere");
        url = next;
      }
      return url === null
        ? { ok: true, value: items }
        : failed("invalid", "the registry list has too many pages");
    },
  };

  return {
    api,
    async pullDiff({ repositoryId, prNumber }, bounds) {
      // The numeric route keeps a renamed or transferred slug from selecting
      // another repository. The transport refuses redirects.
      if (
        !/^[1-9]\d{0,127}$/.test(repositoryId) ||
        !Number.isSafeInteger(prNumber) ||
        prNumber < 1
      )
        return undefined;
      const answer = await call(
        `${ORIGIN}/repositories/${repositoryId}/pulls/${prNumber}`,
        bounds,
        { rawBytes: WORK_DIFF_BYTES },
        sendOnce,
      );
      return answer.ok && typeof answer.value.body === "string"
        ? parsePullDiff({
            text: answer.value.body,
            truncated: answer.value.truncated === true,
          })
        : undefined;
    },
    probe: async ({ deadline }) =>
      probeResult(
        await sendOnce(options, request(`${ORIGIN}/rate_limit`, deadline)),
      ),
  };
}
