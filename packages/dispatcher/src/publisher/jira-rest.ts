// Scope: one request of the dispatcher to a Jira Cloud site with its own token,
// and what the answer means: done, refused, limited, or no answer at all. No
// answer to a write is never a refusal: only the issue shows how it ended.
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { retryAfterMs } from "../../../../plugin/shared/outbound/failure.ts";
import { clip } from "../host/issue.ts";
import { ProgramFailed } from "../host/process.ts";
import { isSiteBase } from "./jira-settings.ts";
import { SettingsProblem } from "./owner-files.ts";
import { JiraRateLimited, Unanswered } from "./problem.ts";

/** One request with its answer. */
export const JIRA_DEADLINE_MS = 20_000;
/** A page of history can hold a hundred changes of a long description. */
const ANSWER_BYTES = 16 << 20;
/** A refusal's proof takes 256 characters in all. */
const WORDS_LIMIT = 200;

export type Json = Readonly<Record<string, unknown>>;
export const json = (value: unknown): Json => (isRecord(value) ? value : {});
/** A text that is there. */
export const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Jira's definite no: the request changed nothing. */
export interface JiraRefusal {
  /** Missing when there was no token to send, so Jira was not asked. */
  readonly status?: number;
  /** In Jira's own words, on one line. */
  readonly reason: string;
  /** Only a new sign-in, or its renewal, lets the next request through. */
  readonly signInEnded?: true;
}

/** Jira refused a read. */
export class JiraRefused extends ProgramFailed {
  override name = "JiraRefused";
  readonly refusal: JiraRefusal;
  constructor(refusal: JiraRefusal) {
    super(refusal.reason);
    this.refusal = refusal;
  }
}

/** The answers that say that nothing was done. Any other status that was not
 * asked for, also a redirect, says nothing of a write. */
const REFUSALS = new Set([400, 401, 403, 404, 409, 413, 415, 422]);

export interface JiraRequest {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  /** Below `/rest/api/3/`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Json;
  /** The one status that means done. */
  readonly done: 200 | 201 | 204;
  readonly signal?: AbortSignal | undefined;
}

export type JiraAnswer =
  | { readonly data: Json }
  | { readonly refused: JiraRefusal };

const drop = (response: Response) =>
  void response.body?.cancel().catch(() => undefined);

async function boundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_BYTES) throw new Unanswered("Jira's answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function dataOf(response: Response): Promise<Json> {
  try {
    const data: unknown = JSON.parse(await boundedText(response));
    if (isRecord(data)) return data;
  } catch (error) {
    if (error instanceof Unanswered) throw error;
  }
  throw new Unanswered("Jira's answer cannot be read");
}

/** What a refusal's body says, without the token should Jira repeat it. */
function wordsIn(body: string, token: string): string {
  const said: unknown = JSON.parse(body);
  const { errorMessages, errors, message } = json(said);
  const words = [
    ...(Array.isArray(errorMessages) ? errorMessages : []),
    ...Object.entries(json(errors)).map(([field, why]) =>
      typeof why === "string" ? `${field}: ${why}` : undefined,
    ),
    message,
  ].filter((one) => textOf(one) !== undefined);
  return clip(
    words
      .join("; ")
      .replaceAll(token, "[token]")
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim(),
    WORDS_LIMIT,
  );
}

/** The status alone proves the refusal, so a body that is missing, cut off or
 * no JSON only costs its words. */
async function refusalOf(
  response: Response,
  token: string,
): Promise<JiraRefusal> {
  const { status } = response;
  let words = "";
  try {
    words = wordsIn(await boundedText(response), token);
  } catch (error) {
    void error;
  }
  return {
    status,
    reason: `Jira answered ${status}${words ? `: ${words}` : ""}`,
    ...(status === 401 ? { signInEnded: true } : {}),
  };
}

/** Jira's refusal for a spent quota: a 429, or a 403 that says so in its
 * headers. Any other 403 is a missing right. */
function rateLimit({ status, headers }: Response): JiraRateLimited | undefined {
  const isSpent =
    status === 429 ||
    (status === 403 &&
      (headers.has("retry-after") ||
        headers.get("x-ratelimit-remaining") === "0"));
  if (!isSpent) return undefined;
  const wait = retryAfterMs(headers);
  return new JiraRateLimited(
    status,
    wait !== null && Number.isSafeInteger(wait) ? wait : undefined,
  );
}

/** Whether there is a token to send. The sign-in takes its file away when it
 * ends, and nothing has been sent then. */
function tokenNow(token: () => string): string | JiraRefusal {
  try {
    return token();
  } catch (error) {
    const why = error instanceof SettingsProblem ? `: ${error.message}` : "";
    return {
      reason: clip(`There is no usable Jira token${why}`, WORDS_LIMIT),
      signInEnded: true,
    };
  }
}

/** Sends a request once. Throws `JiraRateLimited` for a spent quota, which
 * applied nothing, and `Unanswered` when nobody knows. No error holds the
 * token, the address or what the platform said. */
export function jiraRest(base: string, token: () => string) {
  if (!isSiteBase(base))
    throw new SettingsProblem("This is not the address of a Jira site");
  return async ({
    method,
    path,
    query = {},
    body,
    done,
    signal,
  }: JiraRequest): Promise<JiraAnswer> => {
    const held = tokenNow(token);
    if (typeof held !== "string") return { refused: held };
    const search = new URLSearchParams(query).toString();
    const deadline = AbortSignal.timeout(JIRA_DEADLINE_MS);
    let response: Response;
    try {
      response = await fetch(
        `${base}/rest/api/3/${path}${search ? `?${search}` : ""}`,
        {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${held}`,
            "User-Agent": "jig-dispatcher",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          // A redirect would carry the token to another place.
          redirect: "manual",
          // On a connection used before, Bun sends a PUT or a DELETE a second
          // time when the first one gets no answer. A write has its own.
          keepalive: method === "GET",
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        },
      );
    } catch {
      throw new Unanswered("Jira did not answer");
    }
    const limited = rateLimit(response);
    if (limited) {
      drop(response);
      throw limited;
    }
    if (REFUSALS.has(response.status))
      return { refused: await refusalOf(response, held) };
    if (response.status !== done) {
      drop(response);
      throw new Unanswered(`Jira answered ${response.status}`);
    }
    if (done !== 204) return { data: await dataOf(response) };
    drop(response);
    return { data: {} };
  };
}
