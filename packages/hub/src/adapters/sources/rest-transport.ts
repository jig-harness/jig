// Scope: how the Hub's trusted readers read a source whose API is REST. What
// differs by kind of source is passed in: its address, how it takes the
// credential and how it names the end of a spent quota. The budget, the
// circuit breaker, the one repeat and the quota wait are those of every source.
import type { Deadline } from "../../core/clock.ts";
import type { ProbeSend } from "../../core/governed-call.ts";
import type { RestPage, SourceTransport } from "../../intake/read.ts";
import { probeResult } from "./graphql-transport.ts";
import {
  type HttpOptions,
  type HttpRequest,
  namedQuotaReset,
  type QuotaReset,
  sendOnce,
  sendRead,
} from "./http.ts";
import { createQuotaWindow } from "./quota-window.ts";

export interface RestTransportOptions extends HttpOptions {
  readonly key: string;
  /** The address every path is under, without a slash at its end. */
  readonly base: string;
  /** The path of the cheapest read that shows the source answers. */
  readonly probePath: string;
  /** The header's value, read again for each request. Undefined while the
   * token has ended and is not renewed. */
  readonly authorization: () => string | undefined;
  /** When a spent quota returns, as this kind of source says it. */
  readonly quotaReset: QuotaReset;
}

/** The address of a path, or undefined when it would leave `base`: the
 * credential goes to no other place. */
function addressOf(
  base: string,
  path: string,
  query: RestPage["query"] = {},
): string | undefined {
  if (!path.startsWith("/")) return undefined;
  const url = URL.parse(`${base}${path}`);
  // Parsing resolves dot segments, so a path that means another one differs.
  if (!url || url.href !== `${base}${path}` || url.search || url.hash)
    return undefined;
  for (const [name, value] of Object.entries(query))
    url.searchParams.append(name, value);
  return url.href;
}

export function createRestTransport(options: RestTransportOptions): {
  readonly send: SourceTransport<RestPage>;
  readonly probe: (input: { deadline: Deadline }) => Promise<ProbeSend>;
  readonly quotaResetAtMs: () => number | undefined;
} {
  const { base, key } = options;
  const quota = createQuotaWindow(options.clock);
  const request = (
    url: string,
    deadline: Deadline,
    admission: Pick<HttpRequest, "budgetKey" | "priority" | "onSend"> = {},
  ): HttpRequest => ({
    key,
    url,
    ...admission,
    get authorization() {
      return options.authorization();
    },
    headers: { Accept: "application/json" },
    quotaReset: (headers, nowMs) =>
      namedQuotaReset(headers, nowMs) ?? options.quotaReset(headers, nowMs),
    deadline,
  });
  return {
    async send({ path, query, deadline, budgetKey, priority, onSend }) {
      onSend?.(null);
      const url = addressOf(base, path, query);
      if (url === undefined) return { kind: "refused", code: "invalid-reply" };
      const answer = await quota.send(() =>
        sendRead(
          options,
          request(url, deadline, { budgetKey, priority, onSend }),
        ),
      );
      return answer.kind === "success"
        ? { kind: "success", value: { data: answer.value.body } }
        : answer;
    },
    quotaResetAtMs: quota.resetAtMs,
    async probe({ deadline }) {
      // A recovery check is one request, and is never repeated.
      const url = `${base}${options.probePath}`;
      return probeResult(
        await quota.send(() => sendOnce(options, request(url, deadline))),
      );
    },
  };
}
