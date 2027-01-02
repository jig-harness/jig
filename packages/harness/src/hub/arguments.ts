import { parseArgs } from "node:util";
import { tokenCalls, type TokenCalls } from "@jig/protocol/bindings/token";
import {
  isJsonObject,
  viewerBodyLimit,
  viewerError,
  writeRequest,
} from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import type {
  ExportCollection,
  ExportStartRequest,
} from "@jig/protocol/hub-export";
import { TOPIC_ROUTES } from "@jig/protocol/topic-calls";

export const HUB_USAGE = `Usage: jig hub <command> [options]

  hello | health
  snapshot [--repo <repo>] [--views work,merge,inbox,health]
  changes --cursor <cursor> [--wait-ms <ms>]
  watch [--repo <repo>] [--cursor-file <path>] [--start-cursor <cursor>] --jsonl
  work list [--repo <repo>]
  work show <workId>
  work retry <workId> --attempt <number> --expected-revision <revision> --key <key> [--reason <reason>]
  work hold <workId> --expected-revision <revision> --key <key> --reason <reason>
  work release <workId> --hold <holdId> --expected-revision <revision> --key <key> [--reason <reason>]
  work stop <workId> --scope <attempt|drive|stage> --key <key> --reason <reason>
      [--attempt <number>] [--stage <pickup|drive|followup|steward>]
  receipt get <workId> <receiptId>
  thread get <workId> <threadId>
  request show <requestId>
  fleet hosts
  token list | token revoke <tokenId> --key <key>
  teams list | teams history
  teams create | teams replace | teams remove --payload '<object>'
  export [--collections work,attempts,results,usage,health,settings,teams]
  api
  call <operation> [--payload '<object>']

api prints the Hub's description of every call that a token can make, as OpenAPI 3.1. Each
operationId in it is an <operation> for call, but topics, questions and tasks have commands
of their own: jig topic, jig decision and jig task.

export writes JSON Lines: a header that names what is left out, one row a line, and a closing
line with "complete":true. Without the closing line the copy is incomplete, and the command
fails. It also fails with "complete":false if a damaged record was left out, which a line
names. It needs a token made with hub.export by name, and holds only what that token may read.
Usage also needs health.read. Without it both lines say what is "withheld".

A hold or stop blocks new work. A stop also ends an agent that is already running, within
about a minute. A hold lets it finish, and nothing is published until the hold is released.
A release lifts the one hold or stop that --hold names. Without --hold it lifts nothing and
lists what is in force, as work show does under holds. A retry, and a stop with --scope
attempt, name the attempt you mean with --attempt. work show has the newest under attempt.
The Hub keeps the reason to explain this request later. Its administrator can remove the text.
Leave out passwords and personal details. A reason has at most 256 characters for retry
and stop, and 512 for hold and release.
Commands accept --json or --jsonl. Paged commands accept --limit and --page-cursor.
Use --payload '<object>' in place of a command's arguments to send a typed protocol payload.
Set JIG_HUB_URL and JIG_HUB_TOKEN in the process environment.
`;

const outputFlags = {
  json: { type: "boolean" },
  jsonl: { type: "boolean" },
} as const;
const options = {
  ...outputFlags,
  help: { type: "boolean", short: "h" },
  payload: { type: "string" },
  repo: { type: "string" },
  views: { type: "string" },
  collections: { type: "string" },
  limit: { type: "string" },
  "page-cursor": { type: "string" },
  cursor: { type: "string" },
  "wait-ms": { type: "string" },
  "batch-id": { type: "string" },
  "part-index": { type: "string" },
  "start-cursor": { type: "string" },
  "cursor-file": { type: "string" },
  "expected-revision": { type: "string" },
  key: { type: "string" },
  reason: { type: "string" },
  "hold-until": { type: "string" },
  hold: { type: "string" },
  scope: { type: "string" },
  stage: { type: "string" },
  attempt: { type: "string" },
} as const;

export type Route = keyof TokenCalls;
type Flag = keyof typeof options;
type Payload = Record<string, unknown>;
type ParsedArgs = ReturnType<
  typeof parseArgs<{
    options: typeof options;
    allowPositionals: true;
    tokens: true;
  }>
>;

const page = { limit: "limit", "page-cursor": "pageCursor" } as const;
const revise = {
  "expected-revision": "expectedEvidenceRevision",
  key: "idempotencyKey",
  reason: "reason",
} as const;
const commands: Readonly<Record<string, Command>> = {
  api: { route: "api.describe" },
  hello: { route: "viewer.hello" },
  version: { route: "hub.version" },
  health: { route: "health.check" },
  snapshot: {
    route: "viewer.snapshot",
    flags: { ...page, repo: "repoFilter", views: "views" },
  },
  changes: {
    route: "viewer.changes",
    flags: {
      cursor: "cursor",
      "wait-ms": "waitMs",
      "batch-id": "batchId",
      "part-index": "partIndex",
    },
  },
  "work list": { route: "work.list", flags: { ...page, repo: "repoIds" } },
  "work show": { route: "work.show", positionals: ["workId"] },
  "work retry": {
    route: "work.retry",
    positionals: ["workId"],
    flags: { ...revise, attempt: "attempt" },
  },
  "work hold": {
    route: "work.hold",
    positionals: ["workId"],
    flags: { ...revise, "hold-until": "holdUntilAtMs" },
  },
  "work release": {
    route: "work.release",
    positionals: ["workId"],
    flags: { ...revise, hold: "holdId" },
  },
  "work stop": {
    route: "work.stop",
    positionals: ["workId"],
    flags: {
      scope: "scope",
      stage: "stage",
      attempt: "attempt",
      key: "idempotencyKey",
      reason: "reason",
    },
  },
  "receipt get": { route: "receipt.get", positionals: ["workId", "receiptId"] },
  "thread get": { route: "thread.get", positionals: ["workId", "threadId"] },
  "request show": { route: "request.show", positionals: ["requestId"] },
  "fleet hosts": { route: "host.capacity", flags: page },
  "token list": { route: "viewer.token.list", flags: page },
  "token revoke": {
    route: "viewer.token.revoke",
    positionals: ["tokenId"],
    flags: { key: "idempotencyKey" },
  },
  "teams list": { route: "teams.list", flags: page },
  "teams history": { route: "teams.history", flags: page },
  "teams create": { route: "teams.create" },
  "teams replace": { route: "teams.replace" },
  "teams remove": { route: "teams.remove" },
};

interface Command {
  route: Route;
  positionals?: string[];
  flags?: Partial<Record<Flag, string>>;
}

export interface WatchOptions {
  repo?: string;
  startCursor?: string;
  cursorFile?: string;
}

export type Invocation =
  | { kind: "help" }
  | { kind: "invalid"; error: ErrorEnvelope }
  | { kind: "watch"; options: WatchOptions }
  | { kind: "export"; collections?: readonly ExportCollection[] | undefined }
  | { kind: "call"; route: Route; request: unknown };

const NUMBER_FLAGS = new Set([
  "limit",
  "wait-ms",
  "part-index",
  "expected-revision",
  "hold-until",
  "attempt",
]);
const CURSOR = /^[A-Za-z0-9_-]{1,4096}$/;

export const validCursor = (cursor: string): boolean => CURSOR.test(cursor);

function invalid(reason: string): Invocation {
  return { kind: "invalid", error: viewerError("invalid-request", reason) };
}

/** Leave every field's value, bound and combination to the generated validator. */
export function cliRequest(route: Route, payload: Payload): unknown {
  return route === "health.check"
    ? undefined
    : { kind: route, v: 1, id: crypto.randomUUID(), payload };
}

export function requestProblem(
  route: Route,
  request: unknown,
): ErrorEnvelope | undefined {
  const peer = {
    versions: [1],
    capabilities: tokenCalls.routes[route]?.capabilities ?? [],
  };
  const written = writeRequest(tokenCalls, route, request, peer, {
    listener: "feed",
  });
  if (!written.ok) return viewerError("invalid-request", written.reason);
  const limit = viewerBodyLimit(route);
  if (new TextEncoder().encode(written.wire.body).byteLength > limit)
    return viewerError(
      "payload-too-large",
      `The Hub request exceeds ${limit / 1024} KiB.`,
    );
  return undefined;
}

function fieldValue(flag: string, value: string): unknown {
  if (NUMBER_FLAGS.has(flag)) return /^\d+$/.test(value) ? Number(value) : null;
  if (flag === "views" || flag === "collections") return value.split(",");
  return value;
}

function parseWatch(
  flags: Record<string, unknown>,
  words: string[],
): Invocation {
  const {
    repo,
    "start-cursor": startCursor,
    "cursor-file": cursorFile,
    jsonl,
  } = flags;
  const allowed = new Set(["repo", "start-cursor", "cursor-file", "jsonl"]);
  if (
    words.length ||
    jsonl !== true ||
    Object.keys(flags).some((flag) => !allowed.has(flag))
  )
    return invalid(
      "Use jig hub watch --jsonl with optional --repo, --start-cursor or --cursor-file.",
    );
  if (typeof startCursor === "string" && !validCursor(startCursor))
    return invalid(
      "The start cursor must be an opaque Hub cursor of at most 4096 characters.",
    );
  if (cursorFile === "") return invalid("The cursor file path is empty.");
  const watch = {
    ...(typeof repo === "string" ? { repo } : {}),
    ...(typeof startCursor === "string" ? { startCursor } : {}),
    ...(typeof cursorFile === "string" ? { cursorFile } : {}),
  };
  const snapshot = cliRequest("viewer.snapshot", {
    views: ["work"],
    ...(watch.repo === undefined ? {} : { repoFilter: watch.repo }),
  });
  const error = requestProblem("viewer.snapshot", snapshot);
  return error ? { kind: "invalid", error } : { kind: "watch", options: watch };
}

function parseExport(
  flags: Record<string, unknown>,
  words: string[],
): Invocation {
  const { collections: listed, ...others } = flags;
  if (
    words.length ||
    Object.keys(others).some((flag) => flag !== "jsonl" && flag !== "json")
  )
    return invalid("Use jig hub export with optional --collections.");
  const payload =
    typeof listed === "string"
      ? { collections: fieldValue("collections", listed) }
      : {};
  const request = cliRequest("export.start", payload);
  const error = requestProblem("export.start", request);
  return error
    ? { kind: "invalid", error }
    : {
        kind: "export",
        collections: (request as ExportStartRequest).payload.collections,
      };
}

function checkedCall(route: Route, payload: Payload): Invocation {
  const request = cliRequest(route, payload);
  const error = requestProblem(route, request);
  return error ? { kind: "invalid", error } : { kind: "call", route, request };
}

function jsonCall(route: Route, raw: string): Invocation {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return invalid("The --payload value must be valid JSON.");
  }
  if (!isJsonObject(value))
    return invalid("The --payload value must be a JSON object.");
  return checkedCall(route, value);
}

function flagCall(
  command: Command,
  args: string[],
  flags: ParsedArgs["values"],
): Invocation {
  const fields = command.positionals ?? [];
  if (args.length !== fields.length)
    return invalid(
      "The Hub command has missing or extra arguments. See jig hub --help.",
    );
  const payload: Payload = Object.fromEntries(
    fields.map((field, i) => [field, args[i]]),
  );
  for (const [option, field] of Object.entries(command.flags ?? {})) {
    const value = flags[option as Flag];
    if (typeof value !== "string") continue;
    if (field === "repoIds") payload.filter = { repoIds: [value] };
    else payload[field] = fieldValue(option, value);
  }
  if (command.route === "viewer.snapshot") payload.views ??= ["work"];
  if (command.route === "viewer.hello")
    Object.assign(payload, { clientKind: "cli", protocolVersions: [1] });
  return checkedCall(command.route, payload);
}

/** Calls with a command of their own. A lead's key belongs neither on a command
 * line nor in the output, where `jig hub call` would put it. */
const OWN_COMMAND: ReadonlySet<string> = new Set(Object.keys(TOPIC_ROUTES));

const isRoute = (name: string): name is Route =>
  Object.hasOwn(tokenCalls.routes, name);

/** Any call a token can make, by the name the description gives it. */
function commandNamed(name: string, [first, operation = ""]: string[]) {
  if (first === "call")
    return isRoute(operation) ? { route: operation } : undefined;
  return Object.hasOwn(commands, name) ? commands[name] : undefined;
}

function parseCall(words: string[], flags: ParsedArgs["values"]): Invocation {
  if (words[0] === "call" && OWN_COMMAND.has(words[1] ?? ""))
    return invalid(
      "Topics, questions and tasks have commands of their own. See jig topic --help, jig decision --help and jig task --help.",
    );
  const sub = words.slice(0, 2).join(" ");
  const name = Object.hasOwn(commands, sub) ? sub : (words[0] ?? "");
  const command = commandNamed(name, words);
  if (command === undefined)
    return invalid("Unknown Hub command. See jig hub --help.");

  const args = words.slice(name.includes(" ") || name === "call" ? 2 : 1);
  const flagsForCommand = command.flags ?? {};
  const inputOptions = Object.keys(flags).filter(
    (flag) => flag !== "json" && flag !== "jsonl" && flag !== "payload",
  );
  if (inputOptions.some((flag) => !Object.hasOwn(flagsForCommand, flag)))
    return invalid(
      "This Hub command does not accept one of the supplied options.",
    );
  if (flags.payload !== undefined) {
    if (args.length || inputOptions.length || command.route === "health.check")
      return invalid(
        "The --payload option replaces the command's positional arguments and payload options.",
      );
    return jsonCall(command.route, flags.payload);
  }
  return flagCall(command, args, flags);
}

export function parseHubArgs(argv: readonly string[]): Invocation {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs({
      args: [...argv],
      options,
      allowPositionals: true,
      tokens: true,
    });
  } catch {
    return invalid(
      "Unknown option or missing option value. See jig hub --help.",
    );
  }
  const { values: flags, positionals: words, tokens } = parsed;
  if (flags.help || words[0] === "help" || argv.length === 0)
    return { kind: "help" };
  const names = tokens.flatMap((token) =>
    token.kind === "option" ? [token.name] : [],
  );
  if (new Set(names).size !== names.length || (flags.json && flags.jsonl))
    return invalid(
      "Provide each option once and choose a single output format.",
    );
  if (words[0] === "watch") return parseWatch(flags, words.slice(1));
  if (words[0] === "export") return parseExport(flags, words.slice(1));
  return parseCall(words, flags);
}
