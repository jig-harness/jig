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
  /** Where a push goes, as git was told: a remote's name or an address; the branch's own when absent. */
  readonly destination?: string;
  /** Why the request cannot be read, so nothing can say what it writes to. */
  readonly unreadable?: string;
  /** Where the command runs, when that is not this process's own directory or environment. */
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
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
    const why = error instanceof Error ? error.message : String(error);
    return failed(
      AUTHORITY_UNVERIFIED,
      `${AUTHORITY_UNVERIFIED}: ${publication.act} was not sent, because whether it may be could not be established: ${why}`,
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

/** The value of the first of `names` in `args`, as `--name value`, `--name=value` or `-Xvalue`. */
function flagValue(
  args: readonly string[],
  names: readonly string[],
): string | undefined {
  for (const [at, arg] of args.entries()) {
    for (const name of names) {
      if (arg === name) return args[at + 1] ?? "";
      if (name.startsWith("--") && arg.startsWith(`${name}=`))
        return arg.slice(name.length + 1);
      if (!name.startsWith("--") && arg.length > 2 && arg.startsWith(name))
        return arg.slice(name.length).replace(/^=/, "");
    }
  }
  return undefined;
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

/** The string values written inside a document in place of a variable: `threadId: "PRRT_1"`. */
const inlineNodes = (document: string): string[] =>
  [...document.matchAll(/\b(\w*ids?)\s*:\s*\[?\s*"([^"\\\n]+)"/gi)].flatMap(
    ([, name = "", id = ""]) => (namesNode(name) ? [id] : []),
  );

/** What a GraphQL request publishes: nothing for a query. */
export function graphqlPublication(
  document: string,
  variables: unknown,
  about: Pick<Publication, "system" | "act" | "repositories">,
): Publication | null {
  if (!writesOrStreams(document)) return null;
  const nodes = [...nodesIn(variables), ...inlineNodes(document)];
  return {
    ...about,
    nodes,
    ...(about.system === "github" &&
    nodes.length === 0 &&
    about.repositories.length === 0
      ? { unreadable: "its document names nothing it writes to" }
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
  const input = flagValue(args, ["--input"]);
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

/** The repositories the addresses in a command line name, where one stands in place of a number. */
const addressed = (args: readonly string[]): string[] =>
  args.flatMap(
    (arg) =>
      /^https?:\/\/([^/]+\/[^/]+\/[^/]+)\/(?:pull|issues)\//.exec(arg)?.[1] ??
      [],
  );

/** Whether a subcommand takes a repository as a plain argument: every `gh repo` one, and where an issue is transferred to. */
const takesRepository = (command: string, sub: string): boolean =>
  command === "repo" || `${command} ${sub}` === "issue transfer";

/** The repositories among a command line's plain arguments, as names or addresses. */
const operands = (args: readonly string[]): string[] =>
  args.filter((arg) => /^(?:https?:\/\/)?(?:[\w.-]+\/){1,2}[\w.-]+$/.test(arg));

/** The method of a `gh api` run: the one it names, else a write when it sends anything. */
function apiMethod(args: readonly string[]): string {
  const sends =
    fieldsOf(args).length > 0 || flagValue(args, ["--input"]) !== undefined;
  const method = flagValue(args, ["-X", "--method"]);
  return (method ?? (sends ? "POST" : "GET")).toUpperCase();
}

/** What a `gh api` run publishes. */
function ghApiPublication(
  args: readonly string[],
  stdin: string | undefined,
  repositories: readonly string[],
): Publication | null {
  const route = apiRoute(args);
  if (route === "graphql") return ghGraphql(args, stdin, repositories);
  const method = apiMethod(args);
  return method === "GET" || method === "HEAD"
    ? null
    : restPublication(method, route, repositories, "gh api");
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
  if (command === "" || args.includes("--help")) return null;
  // gh takes the last of several, so each of them is proven.
  const flagged = args.flatMap(
    (_, at) => flagValue(args.slice(at, at + 2), ["-R", "--repo"]) || [],
  );
  const repositories = [
    ...new Set(flagged.length > 0 ? flagged : env.GH_REPO ? [env.GH_REPO] : []),
  ];
  if (args[0] === "api") return ghApiPublication(args, stdin, repositories);
  if (READS.has(`${command} ${sub}`) || READS.has(`${command} *`)) return null;
  const operand = takesRepository(command, sub) ? operands(args) : undefined;
  return {
    system: "github",
    act: `gh ${command}${/^[a-z-]+$/.test(sub) ? ` ${sub}` : ""}`,
    repositories: [
      ...new Set([...repositories, ...addressed(args), ...(operand ?? [])]),
    ],
    nodes: [],
    ...(operand?.length === 0
      ? { unreadable: "it names no repository in full" }
      : {}),
  };
}

/** What a REST write to `route` publishes. */
export function restPublication(
  method: string,
  route: string,
  repositories: readonly string[],
  act = "GitHub",
): Publication {
  const [, owner, name] = /^\/?repos\/([^/?]+)\/([^/?]+)/.exec(route) ?? [];
  // gh fills `{owner}/{repo}` from GH_REPO or the checkout.
  const filled = owner === "{owner}" && name === "{repo}";
  const isNamed =
    owner !== undefined &&
    name !== undefined &&
    !`${owner}${name}`.includes("{");
  const named = isNamed ? [`${owner}/${name}`] : [];
  return {
    system: "github",
    act: `${act} ${method.toUpperCase()}`,
    repositories: [...repositories, ...named],
    nodes: [],
    ...(!filled && !isNamed
      ? { unreadable: "its address names no repository" }
      : {}),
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
  "--exec",
]);

/** git's own options, before its subcommand: where it runs, and whether they say where its remotes are. */
function gitOptions(args: readonly string[]): {
  readonly at: number;
  readonly directories: readonly string[];
  readonly moved: boolean;
} {
  const directories: string[] = [];
  let at = 0;
  let moved = false;
  for (; args[at]?.startsWith("-"); at += 1) {
    const option = args[at] ?? "";
    const value = args[at + 1] ?? "";
    if (option === "-C") directories.push(value);
    // A setting given for this run can name another address for a remote.
    moved ||=
      /^--(?:git-dir|work-tree|namespace)/.test(option) ||
      (option === "-c" && /^(?:remote|url|branch)\./i.test(value));
    if (GIT_VALUED.has(option)) at += 1;
  }
  return { at, directories, moved };
}

/** The remote or address a push names: its first operand, else its `--repo`. */
function pushDestination(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") return args[i + 1];
    if (!arg.startsWith("-")) return arg;
    if (PUSH_VALUED.has(arg)) i += 1;
  }
  return flagValue(
    args.filter((arg) => arg.startsWith("--repo")),
    ["--repo"],
  );
}

/** What a `git` run with `args` publishes: a push, and nothing else. */
function gitPublication(args: readonly string[]): Publication | null {
  const { at, directories, moved } = gitOptions(args);
  if (!["push", "send-pack"].includes(args[at] ?? "")) return null;
  const destination = pushDestination(args.slice(at + 1));
  return {
    system: "git",
    act: "git push",
    repositories: [],
    nodes: [],
    ...(destination === undefined ? {} : { destination }),
    ...(directories.length === 0 ? {} : { cwd: directories.join("/") }),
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
  },
>(
  run: (argv: string[], options: O) => Promise<T>,
  refuse: (refusal: PublicationRefusal) => T,
): (argv: string[], options: O) => Promise<T> {
  return (argv, options) => {
    if (guard === undefined) return run(argv, options);
    const publication = commandPublication(argv, options);
    if (publication === null) return run(argv, options);
    return publicationRefusal(publication).then((refusal) =>
      refusal === null ? run(argv, options) : refuse(refusal),
    );
  };
}
