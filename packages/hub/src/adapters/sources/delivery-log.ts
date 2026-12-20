// Scope: GitHub's App webhook log. A POST asks GitHub to try again, and only a
// later entry in the log can say that GitHub delivered it.
import { type Deadline, startDeadline } from "../../core/clock.ts";
import {
  type GovernedDependencies,
  governedCall,
} from "../../core/governed-call.ts";
import { failed, ok } from "../../core/outcome.ts";
import { instantMs, stableId } from "../../intake/values.ts";
import { fieldsOf } from "../source-bindings/answer-fields.ts";
import { probeResult } from "./graphql-transport.ts";
import { type HttpOptions, sendOnce } from "./http.ts";

const URL_OF_LOG = "https://api.github.com/app/hook/deliveries";
const PAGE_SIZE = 100;

export interface DeliveryEntry {
  /** Digits. GitHub's 64-bit IDs can pass what a number holds. */
  readonly id: string;
  readonly guid: string;
  readonly repositoryId: string | undefined;
  readonly at: number;
  readonly status: number;
  readonly redelivery: boolean;
}

function entryOf(raw: unknown): DeliveryEntry | undefined {
  const entry = fieldsOf(raw);
  if (!entry) return undefined;
  const id = stableId(entry.id);
  const { guid, delivered_at, status_code, redelivery } = entry;
  const at = instantMs(delivered_at);
  if (
    id === undefined ||
    !/^\d+$/.test(id) ||
    typeof guid !== "string" ||
    guid.length === 0 ||
    guid.length > 128 ||
    at === undefined ||
    typeof redelivery !== "boolean"
  )
    return undefined;
  const status = status_code ?? 0;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 0 ||
    status > 599
  )
    return undefined;
  return {
    id,
    guid,
    repositoryId: stableId(entry.repository_id),
    at,
    status,
    redelivery,
  };
}

function nextPage(headers: Headers): string | null | undefined {
  const next = headers
    .get("link")
    ?.split(",")
    .find((part) => /;\s*rel="next"/.test(part));
  if (next === undefined) return null;
  const value = next.match(/^\s*<([^>]+)>/)?.[1];
  const url = value === undefined ? null : URL.parse(value);
  return url &&
    `${url.origin}${url.pathname}` === URL_OF_LOG &&
    !url.username &&
    !url.password &&
    !url.hash
    ? url.href
    : undefined;
}

export type DeliveryLog = ReturnType<typeof createDeliveryLog>;

export function createDeliveryLog(
  options: HttpOptions & {
    readonly governed: GovernedDependencies;
    readonly key: string;
    readonly token: () => string;
  },
) {
  const { governed, key, token, clock, requestId } = options;
  async function send(url: string, deadline: Deadline, acceptedPost = false) {
    return await sendOnce(options, {
      key,
      url,
      deadline,
      ...(acceptedPost ? { acceptedPost: true } : { exactNumbers: true }),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token()}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  }

  function call(
    url: string,
    signal: AbortSignal,
    beforePost?: () => Promise<boolean>,
  ) {
    return governedCall(governed, {
      key,
      cost: 1,
      deadline: startDeadline(clock, { allowancesMs: [5_000], signal }),
      requestId: requestId(),
      send: async ({ deadline }) => {
        if (beforePost && !(await beforePost()))
          return { kind: "refused", code: "cancelled" };
        const answer = await send(url, deadline, beforePost !== undefined);
        return answer.kind === "remote-failure"
          ? { ...answer, exhausted: true }
          : answer;
      },
    });
  }

  return {
    async list(cursor: string | null, signal: AbortSignal) {
      const answer = await call(
        cursor ?? `${URL_OF_LOG}?per_page=${PAGE_SIZE}`,
        signal,
      );
      if (!answer.ok) return answer;
      const { body, headers } = answer.value;
      const next = nextPage(headers);
      if (
        !Array.isArray(body) ||
        body.length > PAGE_SIZE ||
        next === undefined ||
        (next === cursor && next !== null)
      )
        return failed("invalid-reply", { waitMs: null });
      const entries: DeliveryEntry[] = [];
      /** When each entry that cannot be read was made, as far as it says. */
      const unreadable: number[] = [];
      for (const raw of body) {
        const entry = entryOf(raw);
        if (entry) entries.push(entry);
        else
          unreadable.push(instantMs(fieldsOf(raw)?.delivered_at) ?? Infinity);
      }
      return ok({ entries, next, unreadable });
    },
    redeliver: (
      id: string,
      signal: AbortSignal,
      reserve: () => Promise<boolean>,
    ) => call(`${URL_OF_LOG}/${id}/attempts`, signal, reserve),
    probe: async ({ deadline }: { deadline: Deadline }) =>
      probeResult(await send(`${URL_OF_LOG}?per_page=1`, deadline)),
  };
}
