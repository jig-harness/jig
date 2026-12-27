// Scope: how the Hub's trusted readers read a source whose API is REST. What
// differs by kind of source is passed in: its address, how it takes the
// credential and how it names the end of a spent quota. The budget, the
// circuit breaker, the one repeat and the quota wait are those of every source.
import type { Deadline } from "../../core/clock.ts";
import type { ProbeRequest } from "../../core/governed-call.ts";
import type { RestPage, SourceTransport } from "../../intake/read.ts";
import { probeResult } from "./graphql-transport.ts";
import {
  type HttpOptions,
  type HttpRequest,
  namedQuotaReset,
  onCurrentCredential,
  type QuotaReset,
  sendOnce,
  sendRead,
} from "./http.ts";
import { createQuotaWindow } from "./quota-window.ts";

export interface RestTransportOptions extends HttpOptions {
  readonly key: string;
  /** The address every path is under, without a slash at its end. It is the
   * one registered for `key`; a call for another one is refused. */
  readonly base: string;
  /** The path of the cheapest read that shows the source answers. */
  readonly probePath: string;
  /** The header's value, read again for each request. Undefined while the
   * token has ended and is not renewed. */
  readonly authorization: () => string | undefined;
  /** When a spent quota returns, as this kind of source says it. */
  readonly quotaReset: QuotaReset;
  /** The longest wait to believe: the quota window of this kind of source. */
  readonly longestWaitMs: number;
}

/** A source was wired with an address its credential may not be sent to. */
export class UnsafeSourceAddress extends Error {}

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

/** The end a source names, or null when its header holds no valid time: a
 * refusal for a spent quota is still an answer, not an outage. */
const readable =
  (quotaReset: QuotaReset): QuotaReset =>
  (headers, nowMs) => {
    try {
      return quotaReset(headers, nowMs);
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  };

/** Whether a credential may be sent under this address. */
function isSafeBase(base: string): boolean {
  const url = URL.parse(`${base}/`);
  return (
    url?.protocol === "https:" &&
    url.href === `${base}/` &&
    !base.endsWith("/") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

export function createRestTransport(given: RestTransportOptions): {
  readonly send: SourceTransport<RestPage>;
  readonly probe: ProbeRequest["send"];
  readonly quotaResetAtMs: () => number | undefined;
} {
  const options = onCurrentCredential(given, given.authorization);
  const { base, key } = options;
  const probeUrl = addressOf(base, options.probePath);
  if (!isSafeBase(base) || probeUrl === undefined)
    throw new UnsafeSourceAddress(
      "A REST source needs an https address and safe paths",
    );
  const quota = createQuotaWindow(options.clock, options.longestWaitMs);
  const sourceReset = readable(options.quotaReset);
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
      namedQuotaReset(headers, nowMs) ?? sourceReset(headers, nowMs),
    deadline,
  });
  return {
    async send(call) {
      const {
        path,
        query,
        deadline,
        budgetKey,
        priority,
        isolated,
        isolateQuota,
        singleAttempt,
        onSend,
      } = call;
      onSend?.(null);
      const url =
        call.destination === base ? addressOf(base, path, query) : undefined;
      if (url === undefined)
        return { kind: "refused", code: "invalid-reply", unsent: true };
      const faults = isolated
        ? singleAttempt
          ? "isolate-once"
          : "isolate-all"
        : singleAttempt
          ? "once"
          : "retry";
      const answer = await quota.send(
        () =>
          sendRead(
            options,
            request(url, deadline, { budgetKey, priority, onSend }),
            faults,
          ),
        isolateQuota,
      );
      return answer.kind === "success"
        ? { kind: "success", value: { data: answer.value.body } }
        : answer;
    },
    quotaResetAtMs: quota.resetAtMs,
    async probe({ destination, deadline }) {
      if (destination !== base) return { kind: "cancelled" };
      // A recovery check is one request, and is never repeated.
      const answer = await quota.send(() =>
        sendOnce(options, request(probeUrl, deadline)),
      );
      // A check that was not sent does not show that the source answers.
      return answer.kind === "refused" && answer.unsent
        ? { kind: "cancelled" }
        : probeResult(answer);
    },
  };
}
