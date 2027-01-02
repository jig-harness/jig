/**
 * The one place a publication waits for a last word before it leaves: a push,
 * or any write to a forge, a tracker or a store kept outside the machine. A
 * program that may publish only under a condition it must prove again each
 * time (the standalone harness: the target is still unmanaged, `OP-ID-11`)
 * installs a guard with `guardPublications`; every transport that writes asks
 * it right before it sends. With no guard nothing is asked and nothing waits.
 *
 * A command line is read here without running it, and what cannot be shown to
 * only read counts as a write: a `gh` subcommand this module does not know, a
 * `gh api` call with a method or a field, a GraphQL document kept in a file.
 *
 * Portable: no `node:` or `bun:` import, because the hub's forge transport
 * loads it.
 */
import { failed, type Failure, JigError } from "../outcome.ts";
import { currentMs } from "../time.ts";
import { apiRoute, apiRouteAt } from "./gh-route.ts";
import {
  type GithubMutation,
  githubMutation,
  githubMutationTargets,
} from "./github-mutation-targets.ts";
import { writesOrStreams } from "./graphql-document.ts";

/** What is about to be published, as far as the request itself says. */
export interface Publication {
  /** The system written to; `store` is the reflection store a repository configured a command for. */
  readonly system: "github" | "git" | "linear" | "jira" | "notion" | "store";
  /** The act, for a message: `gh pr comment`, `git push`. No value the request carries. */
  readonly act: string;
  /** The repositories it names, each `owner/name` or `host/owner/name`. */
  readonly repositories: readonly string[];
  /** The GraphQL node IDs it writes to, whose repository only the forge knows. */
  readonly nodes: readonly string[];
  /** Set when it changes a project board, which is in no repository. */
  readonly changesBoard?: true;
  /** Set when a REST address says that it may reach a tracker: it changes an issue, or a label or milestone that issues share, or starts a workflow. */
  readonly reachesTracker?: true;
  /** The mutation a GraphQL request sends, when it has a form that can be read. */
  readonly mutation?: GithubMutation;
  /** Where a push goes, as git was told: a remote's name or an address; the branch's own when absent. */
  readonly destination?: string;
  /** Why the request cannot be read, so nothing can say what it writes to. */
  readonly unreadable?: string;
  /** Where the command runs, when that is not this process's own directory or environment. */
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Stops the proof, and with it the publication. */
  readonly signal?: AbortSignal | undefined;
}

/** The stable code a refused publication carries, in its failure and at the start of its reason. */
export const AUTHORITY_UNVERIFIED = "authority-unverified";
export type PublicationRefusal = Failure<typeof AUTHORITY_UNVERIFIED> & {
  readonly managedTarget?: true;
};

/** A managed-target refusal in an outbound error, with the write's destination when known. */
export class ManagedPublication extends JigError<"managed-target"> {
  readonly repository: string | null;

  constructor(reason: string, repository: string | null = null) {
    super("managed-target", reason);
    this.repository = repository;
  }
}

/** Answers why the publication may not go ahead, or `null` when it may. */
export type PublicationGuard = (
  publication: Publication,
) => Promise<PublicationRefusal | null>;

let guard: PublicationGuard | undefined;

/** Installs the guard every publication of this process asks; `undefined` takes it away. */
export function guardPublications(next: PublicationGuard | undefined): void {
  guard = next;
}

/** Whether the harness installed its guard in this process. */
export const publicationsGuarded = (): boolean => guard !== undefined;

/** Why this publication may not go ahead, or `null`. A guard that throws refuses. */
export async function publicationRefusal(
  publication: Publication,
): Promise<PublicationRefusal | null> {
  if (guard === undefined) return null;
  try {
    return await guard(publication);
  } catch (error) {
    const fault = error instanceof Error ? error.name : typeof error;
    return failed(
      AUTHORITY_UNVERIFIED,
      `${AUTHORITY_UNVERIFIED}: ${publication.act} was not sent, because proving its target failed with an unexpected ${fault}`,
      error,
    ).failure;
  }
}

/** The `gh` subcommands that only read, as `command sub` or `command *`. */
const READS: ReadonlySet<string> = new Set([
  "auth status",
  "auth token",
  "cache list",
  "completion *",
  "gist list",
  "gist view",
  "gpg-key list",
  "help *",
  "issue list",
  "issue status",
  "issue view",
  "label list",
  "org list",
  "pr checkout",
  "pr checks",
  "pr diff",
  "pr list",
  "pr status",
  "pr view",
  "project field-list",
  "project item-list",
  "project list",
  "project view",
  "release download",
  "release list",
  "release view",
  "repo list",
  "repo view",
  "ruleset check",
  "ruleset list",
  "ruleset view",
  "run download",
  "run list",
  "run view",
  "run watch",
  "search *",
  "secret list",
  "ssh-key list",
  "status *",
  "variable get",
  "variable list",
  "version *",
  "workflow list",
  "workflow view",
]);

/** Every value `args` gives one of `names`, as `--name value`, `--name=value` or `-Xvalue`. */
function flagValues(
  args: readonly string[],
  names: readonly string[],
): string[] {
  const found: string[] = [];
  for (const [at, arg] of args.entries())
    for (const name of names) {
      if (arg === name) found.push(args[at + 1] ?? "");
      else if (name.startsWith("--") && arg.startsWith(`${name}=`))
        found.push(arg.slice(name.length + 1));
      else if (!name.startsWith("--") && arg.length > 2 && arg.startsWith(name))
        found.push(arg.slice(name.length).replace(/^=/, ""));
    }
  return found;
}

const FIELD_FLAGS = ["-f", "-F", "--raw-field", "--field"] as const;

/** Every `name=value` field of a `gh api` command line. */
function fieldsOf(args: readonly string[]): [string, string][] {
  const found: [string, string][] = [];
  for (const [at, arg] of args.entries()) {
    const flag = FIELD_FLAGS.find((name) =>
      name.startsWith("--")
        ? arg === name || arg.startsWith(`${name}=`)
        : arg.startsWith(name) && !arg.startsWith("--"),
    );
    if (flag === undefined) continue;
    const text =
      arg === flag
        ? (args[at + 1] ?? "")
        : arg.slice(flag.length).replace(/^=/, "");
    const equals = text.indexOf("=");
    if (equals > 0) found.push([text.slice(0, equals), text.slice(equals + 1)]);
  }
  return found;
}

/** What a GraphQL request publishes: nothing for a query. */
export function graphqlPublication(
  document: string,
  variables: unknown,
  about: Pick<Publication, "system" | "act" | "repositories">,
): Publication | null {
  if (!writesOrStreams(document)) return null;
  const nodes = githubMutationTargets(document, variables);
  const mutation = githubMutation(document, variables);
  return {
    ...about,
    nodes: nodes ?? [],
    ...(mutation === undefined ? {} : { mutation }),
    ...(nodes === undefined
      ? { unreadable: "its mutation targets cannot all be established" }
      : {}),
  };
}

/** What a `gh api graphql` run publishes, its document read from the fields or the input. */
function ghGraphql(
  args: readonly string[],
  stdin: string | undefined,
  repositories: readonly string[],
): Publication | null {
  const about = {
    system: "github",
    act: "gh api graphql",
    repositories,
  } as const;
  const unreadable = (why: string): Publication => ({
    ...about,
    nodes: [],
    unreadable: why,
  });
  const input = flagValues(args, ["--input"]).at(-1);
  if (input !== undefined) {
    if (input !== "-" || stdin === undefined)
      return unreadable("its document is in a file");
    let body: unknown;
    try {
      body = JSON.parse(stdin);
    } catch {
      return unreadable("its input is not JSON");
    }
    const { query, variables } = (
      typeof body === "object" && body !== null ? body : {}
    ) as { query?: unknown; variables?: unknown };
    return typeof query === "string"
      ? graphqlPublication(query, variables, about)
      : unreadable("its input holds no document");
  }
  const fields = fieldsOf(args);
  if (new Set(fields.map(([name]) => name)).size !== fields.length)
    return unreadable("it repeats a document field");
  const query = fields.find(([name]) => name === "query")?.[1];
  if (query === undefined) return unreadable("it names no document");
  if (query.startsWith("@")) return unreadable("its document is in a file");
  return graphqlPublication(
    query,
    Object.fromEntries(fields.filter(([name]) => name !== "query")),
    about,
  );
}

/** The repositories the addresses in `args` are of: an address in place of a number names its own. */
const addressed = (args: readonly string[]): string[] =>
  args.flatMap(
    (arg) =>
      /^https?:\/\/([^/]+\/[^/]+\/[^/]+)\/(?:pull|issues)\//.exec(arg)?.[1] ??
      [],
  );

/** An option of `gh pr` and `gh issue` that puts the item on a board or takes it off; `-p` may follow the short options that take no value. */
const BOARD_OPTION = /^(?:--(?:add-|remove-)?project(?:=|$)|-[defw]*p)/;

/** The options of `gh pr` and `gh issue` whose next argument is free text. */
const TEXT_OPTIONS: ReadonlySet<string> = new Set([
  "-b",
  "--body",
  "-t",
  "--title",
  "--subject",
]);

/** Whether an argument puts the item on a board or takes it off. A text may look like such an option, so it is passed over; but only where its own option cannot be the value of the one before it, which would leave the next argument an option. */
function namesBoard(args: readonly string[]): boolean {
  let startsOption = true;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (startsOption && TEXT_OPTIONS.has(arg)) {
      at += 1;
      continue;
    }
    if (BOARD_OPTION.test(arg)) return true;
    startsOption = !arg.startsWith("-") || arg.includes("=");
  }
  return false;
}

/** What a `gh` subcommand publishes, or `null` for one that only reads. */
function ghSubcommand(
  [command, sub]: readonly [string, string],
  args: readonly string[],
  repositories: readonly string[],
): Publication | null {
  if (READS.has(`${command} ${sub}`) || READS.has(`${command} *`)) return null;
  const named = /^[a-z-]+$/.test(sub) ? `${command} ${sub}` : command;
  const changesBoard =
    command === "project" ||
    (["pr", "issue"].includes(command) && namesBoard(args));
  return {
    system: "github",
    act: `gh ${named}`,
    repositories: [...repositories, ...addressed(args)],
    nodes: [],
    ...(changesBoard ? { changesBoard } : {}),
  };
}

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** The method a `gh api` run sends: the one it names (a write, when it names several), else POST when it has a field or an input. */
function apiMethod(args: readonly string[]): string {
  const sends =
    fieldsOf(args).length > 0 || flagValues(args, ["--input"]).length > 0;
  const named = flagValues(args, ["-X", "--method"]).map((method) =>
    method.toUpperCase(),
  );
  return (
    named.find((method) => !READ_METHODS.has(method)) ??
    named[0] ??
    (sends ? "POST" : "GET")
  );
}

/** Whether a `gh api` run asks another host than public GitHub, by its option or a full URL. */
function asksElsewhere(args: readonly string[], written: string): boolean {
  return (
    flagValues(args, ["--hostname"]).some((host) => host !== "github.com") ||
    (written.includes("://") && !written.startsWith(API))
  );
}

/** What a `gh api` run publishes, or `null` for one that only reads. */
function ghApi(
  given: readonly string[],
  stdin: string | undefined,
  repositories: readonly string[],
): Publication | null {
  // `-i` takes no value, so gh reads what follows it as the next short option,
  // whose value is then no address.
  const args = given.map((arg) => arg.replace(/^-i+(?=.)/, "-"));
  const written = args[apiRouteAt(args)] ?? "";
  const method = apiMethod(args);
  const publication =
    apiRoute(args) === "graphql"
      ? ghGraphql(args, stdin, repositories)
      : READ_METHODS.has(method)
        ? null
        : // As it is written, because `apiRoute` drops any slashes before it.
          restPublication(
            method,
            written.startsWith(API) ? written.slice(API.length) : written,
            repositories,
            "gh api",
          );
  return publication !== null && asksElsewhere(args, written)
    ? { ...publication, unreadable: "its address is on another host" }
    : publication;
}

/** What a `gh` run with `args` publishes, or `null` when it only reads. */
function ghPublication(
  args: readonly string[],
  stdin?: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Publication | null {
  const [command = "", sub = ""] = args.filter(
    (arg, at) =>
      !arg.startsWith("-") && !["-R", "--repo"].includes(args[at - 1] ?? ""),
  );
  if (command === "") return null;
  const named = flagValues(args, ["-R", "--repo"]).filter(Boolean);
  const repositories =
    named.length > 0 ? named : [env.GH_REPO ?? ""].filter(Boolean);
  return args[0] === "api"
    ? ghApi(args, stdin, repositories)
    : ghSubcommand([command, sub], args, repositories);
}

const API = "https://api.github.com/";

/**
 * Whether the sender asks for exactly the path that is read here. A URL is
 * rewritten before it is sent (`..` is resolved, a tab dropped, a letter
 * encoded), and a server may decode an encoded dot or slash or join two
 * slashes, so the repository read here could differ from the one written to.
 */
function isPlain(route: string): boolean {
  const path = (route.split("?")[0] ?? "")
    .replace(/^\//, "")
    .replace(/\{(?:owner|repo|branch)\}/g, "filled");
  const url = `${API}${path}`;
  return (
    !/^\/|\/\/|%(?:2e|2f|5c|25)/i.test(path) &&
    URL.canParse(url) &&
    new URL(url).pathname === `/${path}`
  );
}

/** What follows the repository in a route whose write may reach a tracker: what is an issue's by its address (a number alone may be a pull request's), what issues share, and what starts a workflow. */
const TRACKER_ROUTE =
  /^(?:(?:labels|milestones|import|dispatches|actions\/workflows)(?:\/|$)|issues(?!\/(?:comments\/)?\d+(?:\/(?:comments|labels|assignees|lock|reactions)(?:\/|$)|$)))/;

/** What a REST write to `route` publishes. */
export function restPublication(
  method: string,
  route: string,
  repositories: readonly string[],
  act = "GitHub",
): Publication {
  const [, owner, name, rest = ""] =
    /^\/?repos\/([^/?]+)\/([^/?]+)\/?([^?]*)/.exec(route) ?? [];
  // gh fills `{owner}/{repo}` from GH_REPO or the checkout, which the guard
  // proves; a placeholder beside a literal part names a repository it cannot.
  const filled = owner === "{owner}" && name === "{repo}";
  const unreadable =
    owner === undefined || name === undefined
      ? "its address names no repository"
      : !filled && `${owner}${name}`.includes("{")
        ? "its address holds an unresolved repository placeholder"
        : isPlain(route)
          ? undefined
          : "its address isn't written in its plain form";
  return {
    system: "github",
    act: `${act} ${method.toUpperCase()}`,
    repositories: [
      ...repositories,
      ...(filled || unreadable !== undefined ? [] : [`${owner}/${name}`]),
    ],
    nodes: [],
    ...(/^projects(?:\/|$)/.test(rest) ? { changesBoard: true as const } : {}),
    ...(TRACKER_ROUTE.test(rest) ? { reachesTracker: true as const } : {}),
    ...(unreadable === undefined ? {} : { unreadable }),
  };
}

/** git's own options that take their value as the next argument. */
const GIT_VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
]);
/** `git push`'s options that take their value as the next argument. */
const PUSH_VALUED = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--repo",
  "--exec",
]);

/** `path` as git reads a further `-C` after `cwd`: an absolute one replaces it. */
const under = (cwd: string | undefined, path: string): string =>
  cwd === undefined || /^(?:[\\/]|[a-z]:)/i.test(path)
    ? path
    : `${cwd}/${path}`;

/** A setting of one run that can name another address for a remote. */
const MOVES_REMOTES = /^(?:remote|url|branch|include|includeif)\./i;

/** The setting one of git's own options gives, its name first; the name and the value may share the option's argument. */
function settingOf(option: string, value: string): string {
  if (option === "-c" || option === "--config-env") return value;
  if (/^-c./.test(option)) return option.slice(2);
  return option.startsWith("--config-env=")
    ? option.slice("--config-env=".length)
    : "";
}

/** What git's own options before its subcommand say: where the subcommand is, the directory, whether they move its remotes, and whether they rename a subcommand. */
function gitOptions(args: readonly string[]): {
  readonly end: number;
  readonly cwd: string | undefined;
  readonly moved: boolean;
  readonly renamed: boolean;
} {
  let end = 0;
  let cwd: string | undefined;
  let moved = false;
  let renamed = false;
  while (args[end]?.startsWith("-")) {
    const option = args[end] ?? "";
    const value = args[end + 1] ?? "";
    if (option.startsWith("-C"))
      cwd = under(cwd, option === "-C" ? value : option.slice(2));
    const setting = settingOf(option, value);
    moved ||=
      /^--(?:git-dir|work-tree|namespace)/.test(option) ||
      MOVES_REMOTES.test(setting);
    renamed ||= /^alias\./i.test(setting);
    end += GIT_VALUED.has(option) ? 2 : 1;
  }
  return { end, cwd, moved, renamed };
}

/** The remote or address a push with `args` names: its first argument that is no option, which git prefers to a `--repo`, else that. */
function pushDestination(args: readonly string[]): string | undefined {
  const first = args.findIndex(
    (arg, at) =>
      arg === "--" ||
      (!arg.startsWith("-") && !PUSH_VALUED.has(args[at - 1] ?? "")),
  );
  const named =
    first === -1 ? undefined : args[args[first] === "--" ? first + 1 : first];
  return named ?? flagValues(args, ["--repo"]).at(-1);
}

/** The git commands that publish when `push` is their own command. */
const PUSH_WITHIN: ReadonlySet<string> = new Set(["lfs", "subtree"]);

/** What a `git` run with `args` publishes: a push, and nothing else. */
function gitPublication(args: readonly string[]): Publication | null {
  const { end, cwd, moved, renamed } = gitOptions(args);
  const command = args[end] ?? "";
  const within =
    PUSH_WITHIN.has(command) && args.slice(end + 1).includes("push");
  if (!["push", "send-pack"].includes(command) && !within && !renamed)
    return null;
  const unreadable = within
    ? "it pushes through another git command"
    : renamed
      ? "its own options give a git command another name"
      : moved
        ? "its own options say where its remotes are"
        : undefined;
  const destination =
    unreadable === undefined ? pushDestination(args.slice(end + 1)) : undefined;
  return {
    system: "git",
    act: "git push",
    repositories: [],
    nodes: [],
    ...(destination === undefined ? {} : { destination }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(unreadable === undefined ? {} : { unreadable }),
  };
}

/** What a process start publishes: a `gh` run that writes or a `git push`, whatever path the program has. */
export function commandPublication(
  argv: readonly string[],
  options: {
    readonly stdin?: string | undefined;
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  },
): Publication | null {
  const [program = "", ...args] = argv;
  const name = program
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.(?:exe|cmd)$/i, "");
  const publication =
    name === "gh"
      ? ghPublication(args, options.stdin, options.env)
      : name === "git"
        ? gitPublication(args)
        : null;
  if (publication === null) return null;
  const cwd = within(options.cwd, publication.cwd);
  return {
    ...publication,
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
}

/** `inner` as seen from `outer`, as `git -C` reads it. */
function within(outer?: string, inner?: string): string | undefined {
  if (inner === undefined || outer === undefined) return inner ?? outer;
  return /^(?:[\\/]|[a-z]:)/i.test(inner) ? inner : `${outer}/${inner}`;
}

/** Why a start of `argv` may not publish, or `null`: for a program that is not started through `guardedRunner`. */
export async function commandRefusal(
  argv: readonly string[],
  options: Pick<GuardedOptions, "stdin" | "cwd" | "env">,
): Promise<PublicationRefusal | null> {
  const publication = commandPublication(argv, options);
  return publication === null ? null : publicationRefusal(publication);
}

/** What the guard needs to know of a run, and what it changes in it. */
interface GuardedOptions {
  stdin?: string | undefined;
  cwd?: string | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  timeoutSec?: number;
  signal?: AbortSignal;
  /** The caller's own last check, made after the guard answered and right before the start; it throws to stop the run. */
  beforeStart?: () => Promise<void>;
}

/**
 * A process runner that asks the guard before a start that publishes; `refuse`
 * makes the failed result of one that may not. The time the guard takes counts
 * against the run's own deadline. Without a guard it is `run`.
 */
export function guardedRunner<T, O extends GuardedOptions>(
  run: (argv: string[], options: O) => Promise<T>,
  refuse: (refusal: PublicationRefusal) => T,
): (argv: string[], options: O) => Promise<T> {
  const start = (argv: string[], options: O): Promise<T> =>
    options.beforeStart === undefined
      ? run(argv, options)
      : options.beforeStart().then(() => run(argv, options));
  return async (argv, options) => {
    const publication =
      guard === undefined ? null : commandPublication(argv, options);
    if (publication === null) return start(argv, options);
    const began = currentMs();
    const { signal, timeoutSec } = options;
    const bounds = [
      ...(signal === undefined ? [] : [signal]),
      ...(timeoutSec === undefined
        ? []
        : [AbortSignal.timeout(Math.ceil(timeoutSec * 1_000))]),
    ];
    const refusal = await publicationRefusal(
      bounds.length === 0
        ? publication
        : { ...publication, signal: AbortSignal.any(bounds) },
    );
    const unsent = (why: string): T =>
      refuse(
        failed(
          AUTHORITY_UNVERIFIED,
          `${AUTHORITY_UNVERIFIED}: ${publication.act} was not sent, because ${why}`,
        ).failure,
      );
    const left =
      timeoutSec === undefined
        ? undefined
        : timeoutSec - (currentMs() - began) / 1_000;
    if (left !== undefined && left <= 0)
      return unsent("proving its target took all the time it had");
    if (refusal !== null) return refuse(refusal);
    if (signal?.aborted === true) return unsent("it was cancelled");
    return start(
      argv,
      left === undefined ? options : { ...options, timeoutSec: left },
    );
  };
}
