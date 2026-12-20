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
import { failed, type Failure } from "../outcome.ts";
import { apiRoute } from "./gh-route.ts";
import { dropped } from "../dropped.ts";
import { writesOrStreams } from "./graphql-document.ts";

/** What is about to be published, as far as the request itself says. */
export interface Publication {
  /** The system written to: `github`, `git`, `linear`, `jira` or `notion`. */
  readonly system: "github" | "git" | "linear" | "jira" | "notion";
  /** The act, for a message: `gh pr comment`, `git push`. No value the request carries. */
  readonly act: string;
  /** The repositories it names, each `owner/name` or `host/owner/name`. */
  readonly repositories: readonly string[];
  /** The GraphQL node IDs it writes to, whose repository only the forge knows. */
  readonly nodes: readonly string[];
  /** Where a push goes, as git was told: a remote's name or an address; the branch's own when absent. */
  readonly destination?: string;
  /** Why the request cannot be read, so nothing can say what it writes to. */
  readonly unreadable?: string;
  /** Where the command runs, when that is not this process's own directory or environment. */
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** The stable code a refused publication carries, in its failure and at the start of its reason. */
export const AUTHORITY_UNVERIFIED = "authority-unverified";
export type PublicationRefusal = Failure<typeof AUTHORITY_UNVERIFIED>;

/** Answers why the publication may not go ahead, or `null` when it may. */
export type PublicationGuard = (
  publication: Publication,
) => Promise<PublicationRefusal | null>;

let guard: PublicationGuard | undefined;

/** Installs the guard every publication of this process asks; `undefined` takes it away. */
export function guardPublications(next: PublicationGuard | undefined): void {
  guard = next;
}

/** Why this publication may not go ahead, or `null`. A guard that throws refuses. */
export async function publicationRefusal(
  publication: Publication,
): Promise<PublicationRefusal | null> {
  if (guard === undefined) return null;
  try {
    return await guard(publication);
  } catch (error) {
    dropped(error, "the publication is refused in its place");
    const kind = error instanceof Error ? error.name : "unknown error";
    return failed(
      AUTHORITY_UNVERIFIED,
      `${AUTHORITY_UNVERIFIED}: ${publication.act} was not sent, because whether it may be could not be established (${kind})`,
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

/** A name that holds a node ID, and one whose ID is an organization's vocabulary or the caller's own word, not a thing written to. */
const ID_NAME = /ids?(?:\[\])?$/i;
const NO_TARGET = /(?:option|field|type|clientMutation)ids?(?:\[\])?$/i;
const namesNode = (name: string): boolean =>
  ID_NAME.test(name) && !NO_TARGET.test(name);

/** The node IDs in a mutation's variables: every string under a name that ends in `id` or `ids`. */
function nodesIn(value: unknown, name = ""): string[] {
  if (typeof value === "string")
    return namesNode(name) && value !== "" ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => nodesIn(item, name));
  return typeof value === "object" && value !== null
    ? Object.entries(value).flatMap(([key, held]) => nodesIn(held, key))
    : [];
}

/** The string values written inside a document in place of a variable. */
const inlineNodes = (document: string): string[] =>
  [
    ...document.matchAll(/\b(\w*ids?)\s*:\s*(\[[^\]]*\]|"[^"\\\n]+")/gi),
  ].flatMap(([, name = "", value = ""]) =>
    !namesNode(name)
      ? []
      : [...value.matchAll(/"([^"\\\n]+)"/g)].map(([, id = ""]) => id),
  );

/** What a GraphQL request publishes: nothing for a query. */
export function graphqlPublication(
  document: string,
  variables: unknown,
  about: Pick<Publication, "system" | "act" | "repositories">,
): Publication | null {
  if (!writesOrStreams(document)) return null;
  const nodes = [...nodesIn(variables), ...inlineNodes(document)];
  return nodes.length === 0 && about.repositories.length === 0
    ? { ...about, nodes, unreadable: "it names nothing that it writes to" }
    : { ...about, nodes };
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
  const query = fields.find(([name]) => name === "query")?.[1];
  if (query === undefined) return unreadable("it names no document");
  if (query.startsWith("@")) return unreadable("its document is in a file");
  return graphqlPublication(
    query,
    Object.fromEntries(fields.filter(([name]) => name !== "query")),
    about,
  );
}

/** What a `gh` run other than `gh api` publishes; a command nobody listed as a read counts as a write. */
function ghCommandPublication(
  [command, sub]: readonly [string, string],
  args: readonly string[],
  repositories: readonly string[],
): Publication | null {
  if (READS.has(`${command} ${sub}`) || READS.has(`${command} *`)) return null;
  // An address in place of a number names its own repository.
  const addressed = args.flatMap(
    (arg) =>
      /^https?:\/\/([^/]+\/[^/]+\/[^/]+)\/(?:pull|issues)\//.exec(arg)?.[1] ??
      [],
  );
  return {
    system: "github",
    act: `gh ${command}${/^[a-z-]+$/.test(sub) ? ` ${sub}` : ""}`,
    repositories: [...repositories, ...addressed],
    nodes: [],
  };
}

/** The method a `gh api` run sends: the one it names (a write, when it names several), else POST when it has a field or an input. */
function apiMethod(args: readonly string[]): string {
  const hasBody =
    fieldsOf(args).length > 0 || flagValues(args, ["--input"]).length > 0;
  const named = flagValues(args, ["-X", "--method"]).map((method) =>
    method.toUpperCase(),
  );
  return (
    named.find((method) => !READ_METHODS.has(method)) ??
    named[0] ??
    (hasBody ? "POST" : "GET")
  );
}

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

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
  const named = flagValues(args, ["-R", "--repo"]);
  const repositories = [
    ...(named.length > 0 ? named : [env.GH_REPO ?? ""]),
  ].filter((repository) => repository !== "");
  if (args[0] !== "api")
    return ghCommandPublication([command, sub], args, repositories);
  const route = apiRoute(args);
  if (route === "graphql") return ghGraphql(args, stdin, repositories);
  const method = apiMethod(args);
  return READ_METHODS.has(method)
    ? null
    : restPublication(method, route, repositories, "gh api");
}

/** What a REST write to `route` publishes. */
export function restPublication(
  method: string,
  route: string,
  repositories: readonly string[],
  act = "GitHub",
): Publication {
  const [, owner, name] = /^\/?repos\/([^/?]+)\/([^/?]+)/.exec(route) ?? [];
  const about = {
    system: "github",
    act: `${act} ${method.toUpperCase()}`,
    nodes: [],
  } as const;
  if (owner === undefined || name === undefined)
    return {
      ...about,
      repositories,
      unreadable: "its route names no repository",
    };
  // A placeholder is resolved by gh from its runtime context. This guard does
  // not have that parser, so it must not prove a different literal target.
  if (owner.startsWith("{") || name.startsWith("{"))
    return {
      ...about,
      repositories,
      unreadable: "its route contains an unresolved repository placeholder",
    };
  const named = [`${owner}/${name}`];
  return { ...about, repositories: [...repositories, ...named] };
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
  "--exec",
  "--repo",
]);

/** Whether one of git's own options sends a push somewhere the checkout's settings do not say. */
const movesRemotes = (option: string, value: string): boolean =>
  /^--(?:git-dir|work-tree|namespace)/.test(option) ||
  /^(?:remote|url|branch|include|includeif)\./i.test(value);

/** Config overrides may put the key and value in the same argument. */
function gitConfiguration(option: string, value: string): string {
  if (option === "-c" || option === "--config-env") return value;
  if (option.startsWith("-c") && !option.startsWith("--"))
    return option.slice(2);
  return option.startsWith("--config-env=")
    ? option.slice("--config-env=".length)
    : "";
}

/** git's own options before its command: where the command stands, the folders they enter and whether they move its remotes. */
function gitOptions(args: readonly string[]) {
  const directories: string[] = [];
  let moved = false;
  let alias = false;
  let at = 0;
  while (args[at]?.startsWith("-")) {
    const [option = "", value = ""] = args.slice(at, at + 2);
    if (option.startsWith("-C"))
      directories.push(option === "-C" ? value : option.slice(2));
    const config = gitConfiguration(option, value);
    moved ||= movesRemotes(option, config);
    alias ||= /^alias\./i.test(config);
    at += GIT_VALUED.has(option) ? 2 : 1;
  }
  return { at, directories, moved, alias };
}

/** Where `git push` with `args` sends: its first argument that is no option, else its `--repo`. */
function pushDestination(args: readonly string[]): string | undefined {
  const named = flagValues(args, ["--repo"]).at(-1);
  if (named !== undefined) return named;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--") return args[at + 1];
    if (!arg.startsWith("-")) return arg;
    if (PUSH_VALUED.has(arg)) at += 1;
  }
  return undefined;
}

/** The git commands that publish, and those that do when `push` is their own command. */
const PUSHES: ReadonlySet<string> = new Set(["push", "send-pack"]);
const PUSH_WITHIN: ReadonlySet<string> = new Set(["lfs", "subtree"]);

/** Why a git run can publish in a way this module does not read, or nothing. */
function unreadPush(
  args: readonly string[],
  at: number,
  alias: boolean,
): string | undefined {
  if (PUSH_WITHIN.has(args[at] ?? "") && args.slice(at + 1).includes("push"))
    return "it pushes through another git command";
  return alias ? "its own options give a git command another name" : undefined;
}

/** What a `git` run with `args` publishes: a push, and nothing else. */
function gitPublication(args: readonly string[]): Publication | null {
  const { at, directories, moved, alias } = gitOptions(args);
  const unread = unreadPush(args, at, alias);
  if (unread !== undefined)
    return {
      system: "git",
      act: "git push",
      repositories: [],
      nodes: [],
      unreadable: unread,
    };
  if (!PUSHES.has(args[at] ?? "")) return null;
  const destination = pushDestination(args.slice(at + 1));
  return {
    system: "git",
    act: "git push",
    repositories: [],
    nodes: [],
    ...(destination === undefined ? {} : { destination }),
    ...(directories.length === 0
      ? {}
      : {
          cwd: directories.reduce(
            (entered, directory) =>
              /^(?:[\\/]|[a-z]:)/i.test(directory)
                ? directory
                : entered === ""
                  ? directory
                  : `${entered}/${directory}`,
            "",
          ),
        }),
    ...(moved
      ? { unreadable: "its own options say where its remotes are" }
      : {}),
  };
}

/** What a process start publishes: a `gh` run that writes or a `git push`, whatever path the program has. */
export function commandPublication(
  argv: readonly string[],
  options: {
    readonly stdin?: string | undefined;
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly signal?: AbortSignal | undefined;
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

/**
 * A process runner that asks the guard before a start that publishes; `refuse`
 * makes the failed result of one that may not. Without a guard it is `run`.
 */
export function guardedRunner<
  T,
  O extends {
    stdin?: string | undefined;
    cwd?: string | undefined;
    env?: Readonly<Record<string, string | undefined>> | undefined;
    signal?: AbortSignal;
    timeoutSec?: number;
  },
>(
  run: (argv: string[], options: O) => Promise<T>,
  refuse: (refusal: PublicationRefusal) => T,
): (argv: string[], options: O) => Promise<T> {
  return (argv, options) => {
    if (guard === undefined) return run(argv, options);
    const publication = commandPublication(argv, options);
    if (publication === null) return run(argv, options);
    const began = performance.now();
    const timeout = options.timeoutSec;
    const signal =
      timeout === undefined
        ? options.signal
        : AbortSignal.any([
            ...(options.signal === undefined ? [] : [options.signal]),
            AbortSignal.timeout(Math.ceil(timeout * 1000)),
          ]);
    return publicationRefusal({ ...publication, signal }).then((refusal) => {
      if (refusal !== null) return refuse(refusal);
      if (signal?.aborted === true)
        return refuse(
          failed(AUTHORITY_UNVERIFIED, "publication was cancelled").failure,
        );
      return run(
        argv,
        timeout === undefined
          ? options
          : {
              ...options,
              timeoutSec: Math.max(
                0,
                timeout - (performance.now() - began) / 1000,
              ),
            },
      );
    });
  };
}
