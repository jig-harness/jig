// Scope: one GraphQL request of the publisher to GitHub, with its own token, and
// what an answer means: data, a refusal, a limit, or no answer at all.
import {
  GitHubRateLimited,
  gitHubRateLimit,
  gitHubWaitMs,
  Unanswered,
} from "./problem.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

const ANSWER_BYTES = 16 << 20;
const DEADLINE_MS = 20_000;

export type Json = Readonly<Record<string, unknown>>;
export const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
export const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.map(object) : [];

/** GitHub's words for a request that it read and will not carry out. */
const REFUSALS = ["NOT_FOUND", "FORBIDDEN", "UNPROCESSABLE"];

/** `silence` is what the error says when no usable answer came. */
export function githubGraphql(
  api: string,
  token: () => string,
  silence: string,
) {
  const url = `${api.replace(/\/v3$/, "")}/graphql`;

  return async function ask(
    query: string,
    variables: Readonly<Record<string, string | readonly string[]>>,
    ending?: AbortSignal,
  ): Promise<{ readonly data: Json } | { readonly refused: string }> {
    const unanswered = () => new Unanswered(silence);
    const bearer = `Bearer ${token()}`;
    let answer: Json;
    let headers = new Headers();
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: bearer,
          "Content-Type": "application/json",
          "User-Agent": "jig-dispatcher",
        },
        body: JSON.stringify({ query, variables }),
        redirect: "manual",
        signal: AbortSignal.any([
          AbortSignal.timeout(DEADLINE_MS),
          ...(ending ? [ending] : []),
        ]),
      });
      headers = response.headers;
      const text = await response.text();
      const limited = gitHubRateLimit(
        response.status,
        response.headers,
        text,
        currentMs,
      );
      if (limited) throw limited;
      if (response.status !== 200 || text.length > ANSWER_BYTES)
        throw unanswered();
      answer = object(JSON.parse(text));
    } catch (error) {
      if (error instanceof GitHubRateLimited) throw error;
      throw unanswered();
    }
    const errors = list(answer.errors);
    if (!errors.length) return { data: object(answer.data) };
    // GitHub refuses a query for its rate limit with an error of this type.
    if (errors.some(({ type }) => type === "RATE_LIMITED"))
      throw new GitHubRateLimited(undefined, gitHubWaitMs(headers, currentMs));
    const refused = errors.find(({ type }) => REFUSALS.includes(String(type)));
    if (!refused) throw unanswered();
    return { refused: String(refused.type) };
  };
}
