// Scope: what a registry trace keeps of each request and its answer: the
// method, the route, what was sent, the answer's status and the fields that
// matter. No header is kept, so no token is; the owner and the repository's
// IDs are replaced, and a text that still holds any of them is refused.
import {
  type Fields,
  fieldsOf,
} from "../../../packages/hub/src/adapters/source-bindings/answer-fields.ts";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** One request, as the trace keeps it. */
export interface TracedRequest {
  method: string;
  route: string;
  /** A GraphQL request's operation name. */
  operation?: string;
  sent?: unknown;
  /** Null when no answer came. */
  status: number | null;
  answer: unknown;
}

/** The fields of an answer that show what GitHub did; any other may name a person or an address, and is dropped. */
const KEPT_FIELDS = new Set([
  ...["data", "repository", "databaseId", "owner", "id", "name"],
  ...["ref", "target", "object", "__typename", "oid", "sha", "tree"],
  ...[
    "history",
    "nodes",
    "parents",
    "totalCount",
    "directory",
    "entries",
    "mode",
  ],
  ...["text", "isBinary", "isTruncated", "byteSize"],
  ...["updateRefs", "errors", "type", "message", "status"],
  ...["ruleset_id", "ruleset_source_type", "source_type", "enforcement"],
  ...["updated_at", "current_user_can_bypass", "rules", "conditions"],
  ...["ref_name", "include", "exclude"],
  ...["bypass_actors", "actor_type", "bypass_mode", "permissions", "admin"],
]);

/** The aliases of the adapter's queries for files and listings. */
const ALIAS = /^(?:[cf]\d+|d\d+_\d+)$/;

function kept(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(kept);
  const fields = fieldsOf(value);
  if (fields === null) return value;
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([name]) => KEPT_FIELDS.has(name) || ALIAS.test(name))
      .map(([name, field]) => [name, kept(field)]),
  );
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function requestOf(url: string, init: RequestInit): TracedRequest {
  const { pathname, search } = new URL(url);
  const request: TracedRequest = {
    method: init.method ?? "GET",
    route: `${pathname.slice(1)}${search}`,
    status: null,
    answer: null,
  };
  const body = typeof init.body === "string" ? jsonOf(init.body) : null;
  const fields: Fields | null = fieldsOf(body);
  if (fields === null) return request;
  if (typeof fields.query !== "string") return { ...request, sent: fields };
  const operation = /^\s*\w+\s+(\w+)/.exec(fields.query)?.[1] ?? "unnamed";
  return { ...request, operation, sent: fields.variables };
}

/** `fetch`, with each request and its answer also added to `requests`. */
export function tracing(fetch: Fetch, requests: TracedRequest[]): Fetch {
  return async (url, init) => {
    const request = requestOf(url, init);
    requests.push(request);
    const answer = await fetch(url, init);
    request.status = answer.status;
    request.answer = kept(jsonOf(await answer.clone().text()));
    return answer;
  };
}

/** What a trace must not hold, each with what stands in its place. */
export type Identity = readonly (readonly [string, string])[];

/** `text` where it stands alone, in either case, and not inside a longer word, number or hash. */
function alone(text: string): RegExp {
  const literal = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![0-9a-z])${literal}(?![0-9a-z])`, "gi");
}

function withoutIdentity(value: unknown, identity: Identity): unknown {
  if (typeof value === "string")
    return identity.reduce(
      (text, [secret, stand]) => text.replace(alone(secret), stand),
      value,
    );
  if (typeof value === "number")
    return identity.find(([secret]) => secret === String(value))?.[1] ?? value;
  if (Array.isArray(value))
    return value.map((item) => withoutIdentity(item, identity));
  const fields = fieldsOf(value);
  if (fields === null) return value;
  return Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      withoutIdentity(field, identity),
    ]),
  );
}

/** `trace` as the text of its file, or null when something of `identity` is still in it. */
export function traceText(trace: object, identity: Identity): string | null {
  const text = `${JSON.stringify(withoutIdentity(trace, identity), null, 2)}\n`;
  return identity.some(([secret]) => alone(secret).test(text)) ? null : text;
}
