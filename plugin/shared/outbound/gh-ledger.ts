/** Account for forge commands at their shared runner, keeping no command argument or query variable but the repository a command addresses. */
import {
  type GhAttribution,
  PAGINATED_RESERVE,
  apiRoute,
  conditional,
  githubCredential,
} from "./github-budget.ts";
import { isRecord } from "../guards.ts";
import { swallow } from "../errors.ts";
import {
  type GhRun,
  ghResponseStatus,
  ghRunFailure,
  graphQLErrorsClass,
} from "./github.ts";
import { callerForChild, operationName } from "./ledger.ts";
import { restOperation } from "./operations.ts";
import {
  apiRepo,
  repoFlag,
  repoOfName,
  scopedCredential,
} from "./github-scope.ts";
import { githubToken } from "./github-credential.ts";
import { PROBE_CALLER } from "./probe-share.ts";

export { restOperation } from "./operations.ts";
import { recordAttempt, type Attempt } from "./record-attempt.ts";
import { currentMs } from "../time.ts";

function parsed(text: string): unknown {
  const body = text.replace(/^HTTP\/[^\r\n]*\r?\n[\s\S]*?\r?\n\r?\n/, "");
  try {
    return JSON.parse(body);
  } catch (error) {
    swallow(error, "an opaque GitHub command answer reports no query cost");
    return null;
  }
}

/** The points a GraphQL answer reports, including an error answer with partial data. */
export function githubCost(body: unknown): number | null {
  if (!isRecord(body)) return null;
  const data = isRecord(body.data) ? body.data : body;
  const rate = data.rateLimit;
  return isRecord(rate) &&
    typeof rate.cost === "number" &&
    Number.isFinite(rate.cost) &&
    rate.cost >= 0
    ? rate.cost
    : null;
}

/** One field flag's value, including gh's joined short form. */
function fieldArgument(args: string[], index: number): string {
  const arg = args[index] ?? "";
  if (["-f", "--raw-field", "-F", "--field"].includes(arg))
    return args[index + 1] ?? "";
  return arg.startsWith("-fquery=") ? arg.slice(2) : "";
}

function commandQuery(
  args: string[],
  stdin: string | undefined,
): string | null {
  if (args[0] !== "api" || apiRoute(args) !== "graphql") return null;
  const body = stdin === undefined ? null : parsed(stdin);
  if (isRecord(body) && typeof body.query === "string") return body.query;
  for (let i = 0; i < args.length; i += 1) {
    const field = fieldArgument(args, i);
    if (field.startsWith("query=")) return field.slice(6);
  }
  return null;
}

function operation(args: string[], stdin: string | undefined): string {
  const query = commandQuery(args, stdin);
  if (query !== null) return operationName(query);
  if (args[0] === "api") {
    const methodAt = args.findIndex(
      (arg) => arg === "--method" || arg === "-X",
    );
    const method = methodAt < 0 ? "GET" : (args[methodAt + 1] ?? "GET");
    const route = apiRoute(args);
    if (
      method.toUpperCase() === "GET" &&
      /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/files$/.test(route)
    )
      return "pr-files";
    return restOperation(method, route);
  }
  return (
    [args[0], args[1]]
      .filter((part) => part !== undefined && /^[a-z-]+$/.test(part))
      .join(" ") || "gh command"
  );
}

/** The `name=value` field a command line sets at `args[i]` (`-f x=…`, `-F x=…`, `-fx=…`, `--field=x=…`), or "". */
function fieldAt(args: string[], i: number): string {
  const arg = args[i] ?? "";
  if (["-f", "--raw-field", "-F", "--field"].includes(arg))
    return args[i + 1] ?? "";
  if (arg.startsWith("-f") || arg.startsWith("-F")) return arg.slice(2);
  if (arg.startsWith("--field=") || arg.startsWith("--raw-field="))
    return arg.slice(arg.indexOf("=") + 1);
  return "";
}

/** The value of the GraphQL variable `name` a command line sets with a field flag (`-f name=…`, `-F name=…`, `-fname=…`). */
function fieldValue(args: string[], name: string): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const field = fieldAt(args, i);
    if (field.startsWith(`${name}=`)) return field.slice(name.length + 1);
  }
  return null;
}

/** The repository a GraphQL request names by its `owner` and `name` (or `repo`) variables, from field flags or the request body; `null` when it names none. */
function graphqlRepository(
  args: string[],
  stdin: string | undefined,
): string | null {
  if (args[0] !== "api" || apiRoute(args) !== "graphql") return null;
  const body = stdin === undefined ? null : parsed(stdin);
  const variables =
    isRecord(body) && isRecord(body.variables) ? body.variables : {};
  const text = (name: string): string | null => {
    const value = variables[name] ?? fieldValue(args, name);
    return typeof value === "string" && value !== "" ? value : null;
  };
  const owner = text("owner");
  const name = text("name") ?? text("repo");
  return owner === null || name === null
    ? null
    : repoOfName(`${owner}/${name}`);
}

/**
 * The repository a run addresses, as cheaply as its command line says it:
 * its `-R`/`--repo` (or a repository URL argument), a `gh api` route under
 * `repos/<owner>/<repo>`, a GraphQL request's `owner` and `name` variables,
 * else `GH_REPO`; `null` when none names one. The working directory's remote
 * is not read for it.
 */
function repositoryOf(
  args: string[],
  stdin: string | undefined,
  env: Record<string, string | undefined>,
): string | null {
  return (
    repoFlag(args) ??
    apiRepo(args) ??
    graphqlRepository(args, stdin) ??
    repoOfName(env.GH_REPO)
  );
}

interface CaptureOptions {
  stdin?: string;
  env?: Record<string, string | undefined>;
  stdout?: string;
  onOutput?: unknown;
}

/** A whole captured answer; inherited, streamed and absent output carries no measurement. */
function capturedOutput(
  result: GhRun & { stdout?: unknown },
  opts: CaptureOptions,
): string | null {
  if ((opts.stdout ?? "pipe") !== "pipe" || opts.onOutput !== undefined)
    return null;
  return typeof result.stdout === "string" ? result.stdout : null;
}

/** Whether a single captured conditional REST response was charged primary quota. */
function conditionalCost(args: string[], result: GhRun): number | null {
  if (
    args[0] !== "api" ||
    apiRoute(args) === "graphql" ||
    args.includes("--paginate") ||
    !conditional(args)
  )
    return null;
  // Status evidence came from governance before stripping or caller-requested headers.
  if (
    result.httpStatus === undefined &&
    !args.some((arg) => arg === "-i" || arg === "--include")
  )
    return null;
  const status = ghResponseStatus(result);
  if (status === 304) return 0;
  return status === 200 ? 1 : null;
}

function estimatedCost(
  args: string[],
  sent: number,
  output: string | null,
): number | null {
  if (output === null || sent === 0) return null;
  return args[0] === "api" && apiRoute(args) === "rate_limit" ? 0 : 1;
}

/** Keep request traffic separate from measured primary cost and opaque command estimates. */
function accountAnswer(
  observation: Attempt,
  args: string[],
  result: GhRun,
  opts: CaptureOptions,
): unknown {
  observation.requests =
    result.held === undefined && !result.spawnFailed ? 1 : 0;
  const output = capturedOutput(result, opts);
  const body = output === null ? null : parsed(output);
  const reported = githubCost(body);
  // gh authenticates its API calls; 304 confirms this conditional read was free.
  const conditional = output === null ? null : conditionalCost(args, result);
  // A read gh paged itself sent pages nobody counted: it is charged what
  // its admission reserved, as an estimate, whether or not it was captured.
  if (args.includes("--paginate") && observation.requests > 0) {
    observation.cost = PAGINATED_RESERVE;
    observation.estimated = true;
    return body;
  }
  // A conditional request charged nothing was answered 304: counted apart,
  // so the ledger shows per route how many reads found nothing changed.
  observation.notModified = conditional === 0 ? 1 : 0;
  observation.cost =
    reported ??
    conditional ??
    estimatedCost(args, observation.requests, output);
  observation.estimated =
    output !== null && reported === null && conditional === null;
  return body;
}

function bodyFailure(body: unknown) {
  if (
    !isRecord(body) ||
    !Array.isArray(body.errors) ||
    body.errors.length === 0
  )
    return null;
  return graphQLErrorsClass(
    body.errors.map((e) =>
      isRecord(e) && typeof e.type === "string" ? e.type : "",
    ),
  );
}

/**
 * The window of the quota owner's record each subcommand the client runs
 * spends, from what the client sends for it: GraphQL queries (`complexity`)
 * or REST requests (`requests`). A subcommand that sends both in equal part
 * (`pr diff`), or whose requests this table does not know, is left out, and
 * its window is unknown; an option that adds a request of the other kind
 * (`pr merge --delete-branch`) does not move the entry.
 */
const SUBCOMMAND_WINDOWS: Readonly<Record<string, "requests" | "complexity">> =
  {
    "pr view": "complexity",
    "pr list": "complexity",
    "pr status": "complexity",
    "pr checks": "complexity",
    "pr create": "complexity",
    "pr edit": "complexity",
    "pr ready": "complexity",
    "pr merge": "complexity",
    "pr comment": "complexity",
    "pr review": "complexity",
    "pr close": "complexity",
    "pr reopen": "complexity",
    "issue view": "complexity",
    "issue list": "complexity",
    "issue status": "complexity",
    "issue create": "complexity",
    "issue edit": "complexity",
    "issue comment": "complexity",
    "issue close": "complexity",
    "issue reopen": "complexity",
    "repo view": "complexity",
    "repo list": "complexity",
    "label list": "complexity",
    "release list": "complexity",
    "project *": "complexity",
    "label create": "requests",
    "label edit": "requests",
    "label delete": "requests",
    "run *": "requests",
    "workflow *": "requests",
    "release view": "requests",
    "release edit": "requests",
    "release delete": "requests",
    "release upload": "requests",
    "release download": "requests",
    "secret *": "requests",
    "variable *": "requests",
    "cache *": "requests",
  };

/** What the window names of the limits GitHub's headers name are in the record. */
const RESOURCE_WINDOWS: Readonly<Record<string, string>> = {
  core: "requests",
  graphql: "complexity",
  search: "search",
};

/**
 * The window of the quota owner's record a run spends, from the best
 * evidence there is: the limit its answer's headers named, else the route
 * of a `gh api` call (`none` for the `rate_limit` endpoint, which spends
 * nothing), else the subcommand's entry in `SUBCOMMAND_WINDOWS`; `unknown`
 * when none of them says.
 */
function quotaWindowOf(args: readonly string[], resource?: string): string {
  if (resource !== undefined && resource !== "")
    return RESOURCE_WINDOWS[resource] ?? resource;
  if (args[0] === "api") {
    const route = apiRoute(args);
    if (route === "graphql") return "complexity";
    if (route === "rate_limit") return "none";
    if (route === "search" || route.startsWith("search/")) return "search";
    return "requests";
  }
  if (args[0] === "search") return "search";
  const [command = "", sub = ""] = args;
  return (
    SUBCOMMAND_WINDOWS[`${command} ${sub}`] ??
    SUBCOMMAND_WINDOWS[`${command} *`] ??
    "unknown"
  );
}

/**
 * The credential a run's row is kept under: the client's. A change probe's
 * run of the stored login that names its repository in `GH_REPO` reads as
 * the account the client picks for that repository, one run per account
 * (`dispatch/lib/change-probe-credentials.ts`), so its row is kept under
 * that repository's credential, the key the account's owner is kept under
 * (`github-owner.ts`): one stored login's probe runs on different accounts
 * keep apart, and the probe share reads each owner's spending.
 */
function rowCredential(env: Record<string, string | undefined>): string {
  const credential = githubCredential(env);
  if (callerForChild() !== PROBE_CALLER || githubToken(env) !== null)
    return credential;
  return scopedCredential(credential, repoOfName(env.GH_REPO));
}

/**
 * Captured conditional status or query points determine cost; opaque commands
 * remain estimated. Local credential operations send none. `attribution` is
 * what governance learnt of the run: the quota owner's record it was kept
 * under and the limit its answer named.
 */
export function recordGhAttempt<T extends GhRun, O>(
  args: string[],
  options: O,
  send: () => Promise<T>,
  attribution: GhAttribution = {},
): Promise<T> {
  if (args[0] === "auth" || args[0] === "--help" || args[0] === "--version")
    return send();
  const opts = options as CaptureOptions;
  const credential = rowCredential(opts.env ?? process.env);
  const observation: Attempt = {
    system: "github",
    credential,
    operation: operation(args, opts.stdin),
    repository: repositoryOf(args, opts.stdin, opts.env ?? process.env),
    requests: 0,
    cost: null,
    unit:
      args[0] === "api" && apiRoute(args) === "graphql" ? "points" : "requests",
    estimated: true,
    owner: null,
    window: quotaWindowOf(args),
  };
  return recordAttempt(
    observation,
    async () => {
      const began = currentMs();
      const result = await send();
      observation.owner = attribution.owner ?? null;
      observation.window = quotaWindowOf(args, attribution.resource);
      const body = accountAnswer(observation, args, result, opts);
      const run =
        typeof result.stderr === "string" && typeof result.code === "number"
          ? ghRunFailure(result, currentMs() - began)
          : null;
      if (run !== null) return { result, failure: run.code };
      return { result, failure: bodyFailure(body) };
    },
    (answer) => answer.failure,
  ).then((answer) => answer.result);
}
