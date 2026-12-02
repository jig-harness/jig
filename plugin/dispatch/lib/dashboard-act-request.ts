/**
 * An act request's body, read and checked for the act route
 * (`dashboard-acts.ts`): a JSON object sent as `application/json`, within
 * its size; for a plan, an address that names its repository, a verb
 * `jig send` knows other than `merge`, and bounded arguments, none of which
 * can turn the route's `--dry-run` into a word. `jig send` checks the rest.
 */
import { parseAddress } from "../../shared/address.ts";
import { isRecord } from "../../shared/guards.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isVerb } from "../../send/lib/verbs.ts";

/** The largest act request body. */
const BODY_BYTES = 16 * 1024;
/** The most arguments after the verb. */
const MAX_ARGS = 16;
/** The longest string in a request. */
const MAX_TEXT = 1000;
/** How long the body may take to arrive; a slower client is cut off. */
const BODY_DEADLINE_MS = 10_000;

/** A refusal before anything runs: the status it answers with, its code and reason. */
export interface Refusal {
  status: number;
  code: string;
  reason: string;
}

/** A value the route goes on with, or the refusal it answers. */
export type Admitted<T> =
  | { ok: true; value: T }
  | { ok: false; refusal: Refusal };

export function refusal(status: number, code: string, reason: string): Refusal {
  return { status, code, reason };
}

export function refused(
  status: number,
  code: string,
  reason: string,
): { ok: false; refusal: Refusal } {
  return { ok: false, refusal: refusal(status, code, reason) };
}

/** A checked act request. */
export interface ActRequest {
  address: string;
  verb: string;
  args: string[];
  /** What one act at a time runs on: the station, the repository's name (never its owner, so two spellings of one repository share it) and the key. */
  target: string;
}

/** A string field of at most `MAX_TEXT` characters. */
function shortText(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MAX_TEXT;
}

function argsOf(value: unknown): Outcome<string[], "args-refused"> {
  if (value === undefined) return ok([]);
  if (!Array.isArray(value) || value.length > MAX_ARGS)
    return failed(
      "args-refused",
      `args must be a list of at most ${MAX_ARGS} strings`,
    );
  if (!value.every((arg) => typeof arg === "string" && arg.length <= MAX_TEXT))
    return failed(
      "args-refused",
      `each argument must be a string of at most ${MAX_TEXT} characters`,
    );
  // The route adds --dry-run itself, and nothing may turn it into a word.
  if (value.some((arg) => arg === "--" || arg.startsWith("--dry-run")))
    return failed("args-refused", "args may not hold -- or --dry-run");
  return ok(value as string[]);
}

/** The act `body` asks for, checked. */
export function actRequest(
  body: Record<string, unknown>,
): Admitted<ActRequest> {
  const { address, verb } = body;
  if (!shortText(address) || !shortText(verb))
    return refused(
      400,
      "act-malformed",
      `address and verb must be strings of at most ${MAX_TEXT} characters`,
    );
  if (verb.toLowerCase() === "merge")
    return refused(
      403,
      "merge-refused",
      "merging stays a person's act at the terminal",
    );
  if (!isVerb(verb))
    return refused(
      400,
      "verb-refused",
      `${JSON.stringify(verb)} is not a verb of jig send`,
    );
  const written = parseAddress(address);
  if (!written.ok)
    return refused(400, "address-refused", written.failure.reason);
  const { station, repo, key } = written.value;
  if (repo === null)
    return refused(
      400,
      "address-refused",
      "the address must name its repository",
    );
  const args = argsOf(body.args);
  if (!args.ok) return refused(400, args.failure.code, args.failure.reason);
  const name = repo.slice(repo.lastIndexOf("/") + 1).toLowerCase();
  return ok({
    address,
    verb,
    args: args.value,
    target: `${station}@${name}#${key.replace(/^#/, "").toLowerCase()}`,
  });
}

/** What a refused plan's log line says was asked: the body's fields, where they are of the right kind. */
export function asked(body: Record<string, unknown>): {
  verb: string | null;
  address: string | null;
  args: string[] | null;
} {
  const { verb, address, args } = body;
  return {
    verb: typeof verb === "string" ? verb : null,
    address: typeof address === "string" ? address : null,
    args:
      Array.isArray(args) && args.every((a) => typeof a === "string")
        ? (args as string[])
        : null,
  };
}

/** The request's body, read to at most `BODY_BYTES`, as a JSON object sent as `application/json`. */
export async function jsonBody(
  request: Request,
): Promise<Admitted<Record<string, unknown>>> {
  const type = request.headers.get("content-type") ?? "";
  const media = type.split(";", 1)[0] as string;
  if (media.trim().toLowerCase() !== "application/json")
    return refused(
      403,
      "body-refused",
      "an act's body is sent as application/json",
    );
  const text = await cappedText(request);
  if (text === null)
    return refused(
      413,
      "body-too-large",
      `an act's body is at most ${BODY_BYTES} bytes`,
    );
  const parsed = attempt("malformed", "", () => JSON.parse(text) as unknown);
  return parsed.ok && isRecord(parsed.value)
    ? ok(parsed.value)
    : refused(403, "body-refused", "an act's body is one JSON object");
}

/** The body as text, or `null` when it is longer than `BODY_BYTES` or does not read. */
async function cappedText(request: Request): Promise<string | null> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    reader.cancel().catch(() => undefined);
  }, BODY_DEADLINE_MS);
  try {
    return await readChunks(reader, chunks, () => late, 0);
  } finally {
    clearTimeout(timer);
  }
}

async function readChunks(
  reader: {
    read(): Promise<
      { done: true; value?: undefined } | { done: false; value: Uint8Array }
    >;
    cancel(): Promise<void>;
  },
  chunks: Uint8Array[],
  late: () => boolean,
  start: number,
): Promise<string | null> {
  let size = start;
  for (;;) {
    const next = await reader.read().then(
      (chunk) => chunk,
      () => null,
    );
    if (next === null || late()) return null;
    if (next.done) break;
    size += next.value.byteLength;
    if (size > BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(next.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
