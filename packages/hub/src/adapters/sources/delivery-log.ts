// Scope: governed GitHub App webhook delivery log client (ADR-0021).
// Lists deliveries from `GET /app/hook/deliveries` and triggers redeliveries
// through `POST /app/hook/deliveries/{id}/attempts`, bounded by the shared
// outbound budget, circuit breaker and per-request deadline.
import { type Deadline, startDeadline } from "../../core/clock.ts";
import {
  type GovernedDependencies,
  governedCall,
  type ProbeSend,
} from "../../core/governed-call.ts";
import { failed, ok, type Outcome } from "../../core/outcome.ts";
import { instantMs } from "../../intake/values.ts";
import { fieldsOf } from "../source-bindings/answer-fields.ts";
import { probeResult } from "./graphql-transport.ts";
import {
  type HttpAnswer,
  type HttpOptions,
  type HttpRequest,
  sendOnce,
  sendRead,
} from "./http.ts";

const ORIGIN = "https://api.github.com";
const DELIVERIES_PATH = "/app/hook/deliveries";
const DELIVERIES_URL = `${ORIGIN}${DELIVERIES_PATH}`;
/** The longest one delivery-log request may take. */
const REQUEST_MS = 10_000;
const PER_PAGE = 100;
/** First page URL of GitHub's App webhook delivery log. */
export const INITIAL_DELIVERIES_URL = `${DELIVERIES_URL}?per_page=${PER_PAGE}`;

export interface GithubDeliveryLogEntry {
  readonly id: number;
  readonly guid: string;
  readonly deliveredAtMs: number;
  readonly statusCode: number | null;
  readonly status: string;
  readonly redelivery: boolean;
  readonly repositoryId?: string;
}

export interface GithubDeliveryLogPage {
  readonly entries: readonly GithubDeliveryLogEntry[];
  readonly nextUrl: string | null;
}

export interface DeliveryLogWait {
  readonly waitMs: number | null;
}

export type DeliveryLogOutcome<Value> = Outcome<Value, string, DeliveryLogWait>;

export interface GithubDeliveryLog {
  listPage(
    url?: string,
    signal?: AbortSignal,
  ): Promise<DeliveryLogOutcome<GithubDeliveryLogPage>>;
  redeliver(
    deliveryId: number,
    signal?: AbortSignal,
  ): Promise<DeliveryLogOutcome<void>>;
  readonly probe: (input: { deadline: Deadline }) => Promise<ProbeSend>;
}

export interface GithubDeliveryLogOptions extends HttpOptions {
  readonly governed: GovernedDependencies;
  readonly key: string;
  readonly token: () => string;
}

/** Validate that a page URL stays strictly on GitHub's App delivery-log route. */
function isDeliveryLogUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    parsed.origin === ORIGIN &&
    parsed.pathname === DELIVERIES_PATH &&
    parsed.username === "" &&
    parsed.password === ""
  );
}

/** The next page URL from a `Link` header: null after the last page, undefined
 * when the header points anywhere other than GitHub's delivery log. */
function nextPage(headers: Headers): string | null | undefined {
  const next = (headers.get("link") ?? "")
    .split(",")
    .find((link) => /;\s*rel="next"(?:\s*;|\s*$)/.test(link));
  if (next === undefined) return null;
  const start = next.indexOf("<");
  const end = next.indexOf(">", start + 1);
  if (start < 0 || end < 0) return undefined;
  const url = next.slice(start + 1, end);
  return isDeliveryLogUrl(url) ? url : undefined;
}

function parseStatusCode(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function parseRepositoryId(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value >= 0
      ? String(value)
      : undefined;
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value)
    ? value
    : undefined;
}

function parseEntry(raw: unknown): GithubDeliveryLogEntry | undefined {
  const record = fieldsOf(raw);
  if (record === null || record === undefined) return undefined;
  const { id, guid, delivered_at, status_code, status, redelivery } = record;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    return undefined;
  const deliveredAtMs = instantMs(delivered_at);
  const statusCode = parseStatusCode(status_code);
  const repositoryId = parseRepositoryId(record.repository_id);
  if (
    deliveredAtMs === undefined ||
    statusCode === undefined ||
    repositoryId === undefined
  )
    return undefined;
  return {
    id,
    guid: typeof guid === "string" ? guid : "",
    deliveredAtMs,
    statusCode,
    status: typeof status === "string" ? status : "",
    redelivery: redelivery === true,
    ...(repositoryId === null ? {} : { repositoryId }),
  };
}

export function createGithubDeliveryLog(
  options: GithubDeliveryLogOptions,
): GithubDeliveryLog {
  const { governed, key, token, requestId } = options;

  const headers = () => ({
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token()}`,
    "X-GitHub-Api-Version": "2022-11-28",
  });

  const buildRequest = (
    url: string,
    deadline: Deadline,
    method: "GET" | "POST" = "GET",
  ): HttpRequest => ({
    key,
    url,
    method,
    headers: headers(),
    deadline,
  });

  async function call(
    url: string,
    method: "GET" | "POST",
    signal?: AbortSignal,
  ): Promise<DeliveryLogOutcome<HttpAnswer>> {
    const outcome = await governedCall<HttpAnswer>(governed, {
      key,
      cost: 1,
      deadline: startDeadline(governed.clock, {
        allowancesMs: [REQUEST_MS],
        ...(signal === undefined ? {} : { signal }),
      }),
      requestId: requestId(),
      send: async ({ deadline }) => {
        const req = buildRequest(url, deadline, method);
        if (method === "GET") return await sendRead(options, req);
        const answer = await sendOnce(options, req);
        return answer.kind === "remote-failure"
          ? { ...answer, exhausted: true }
          : answer;
      },
    });
    if (outcome.ok) return outcome;
    return failed(outcome.failure.code, { waitMs: outcome.failure.waitMs });
  }

  return {
    async listPage(url = `${DELIVERIES_URL}?per_page=${PER_PAGE}`, signal) {
      if (!isDeliveryLogUrl(url))
        return failed("invalid-reply", { waitMs: null });
      const answer = await call(url, "GET", signal);
      if (!answer.ok) return answer;
      const { body, headers: replyHeaders } = answer.value;
      if (!Array.isArray(body))
        return failed("invalid-reply", { waitMs: null });
      const entries: GithubDeliveryLogEntry[] = [];
      for (const item of body) {
        const entry = parseEntry(item);
        if (entry === undefined)
          return failed("invalid-reply", { waitMs: null });
        entries.push(entry);
      }
      const next = nextPage(replyHeaders);
      if (next === undefined) return failed("invalid-reply", { waitMs: null });
      return ok({ entries, nextUrl: next });
    },

    async redeliver(deliveryId, signal) {
      if (!Number.isSafeInteger(deliveryId) || deliveryId < 1)
        return failed("invalid-request", { waitMs: null });
      const answer = await call(
        `${DELIVERIES_URL}/${deliveryId}/attempts`,
        "POST",
        signal,
      );
      return answer.ok ? ok(undefined) : answer;
    },

    probe: async ({ deadline }) =>
      probeResult(
        await sendOnce(
          options,
          buildRequest(`${DELIVERIES_URL}?per_page=1`, deadline, "GET"),
        ),
      ),
  };
}
