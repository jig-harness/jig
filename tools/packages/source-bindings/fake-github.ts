// Scope: a fake `fetch` that answers as api.github.com does, for the routes
// and the GraphQL fields the source-binding registry uses and no others. It
// is as strict as GitHub: each document is held to the schema below, a
// caller sees what its role allows, and a lost compare-and-swap, a refused
// move and a hidden repository have the shapes GitHub gives them. A request
// it does not know is a defect, kept in `defects` for the test to fail on.
import { isRecord } from "../../../plugin/shared/guards.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import {
  blobOid,
  type FakeCommit,
  FakeRepository,
  type FakeFile,
  type FakeRuleset,
  NO_OBJECT,
  type RefRefusal,
  type Role,
  type RulesetDefinition,
} from "./fake-repository.ts";
import {
  type Argument,
  type GraphQLDocument,
  isGitObjectId,
  readDocument,
  type Schema,
  type Selection,
} from "./graphql-document.ts";

const ORIGIN = "https://api.github.com";

/** Who a token belongs to, what it may do, and the offset GitHub writes its times in. */
export interface FakeCaller {
  login: string;
  id: number;
  role: Role;
  offset?: string;
}

/** One request as the fake received it. */
export interface FakeRequest {
  method: string;
  /** The path after the origin, its query included. */
  route: string;
  /** A GraphQL request's operation name, null for any other. */
  operation: string | null;
  body: Record<string, unknown>;
  caller: FakeCaller | undefined;
  signal: AbortSignal | undefined;
}

type Args = Record<string, unknown>;
type Source = Record<string, unknown>;
type GraphQLError = { type?: string; message: string; path?: string[] };

const scalar = { type: null };
const connection = (type: string) => ({ type, args: { first: "Int" } });

const SCHEMA: Schema = {
  Query: {
    repository: {
      type: "Repository",
      args: { owner: "String", name: "String", followRenames: "Boolean" },
    },
  },
  Mutation: {
    updateRefs: {
      type: "UpdateRefsPayload",
      args: { input: "UpdateRefsInput" },
    },
  },
  UpdateRefsPayload: { clientMutationId: scalar },
  Repository: {
    id: scalar,
    databaseId: scalar,
    owner: { type: "RepositoryOwner" },
    object: {
      type: "GitObject",
      args: { oid: "GitObjectID", expression: "String" },
    },
    ref: { type: "Ref", args: { qualifiedName: "String" } },
  },
  RepositoryOwner: { login: scalar },
  Organization: { databaseId: scalar },
  User: { databaseId: scalar },
  Ref: { name: scalar, target: { type: "GitObject" } },
  GitObject: { oid: scalar },
  Commit: {
    oid: scalar,
    tree: { type: "Tree" },
    parents: connection("CommitConnection"),
    history: {
      type: "CommitHistoryConnection",
      args: { first: "Int", path: "String" },
    },
  },
  CommitConnection: { totalCount: scalar, nodes: { type: "Commit" } },
  CommitHistoryConnection: { totalCount: scalar, nodes: { type: "Commit" } },
  Tree: { oid: scalar, entries: { type: "TreeEntry" } },
  TreeEntry: { name: scalar, type: scalar, mode: scalar },
  Blob: {
    oid: scalar,
    text: scalar,
    isBinary: scalar,
    isTruncated: scalar,
    byteSize: scalar,
  },
};

const json = (status: number, body: unknown, headers = {}): Response =>
  Response.json(body, { status, headers });

const notFound = () => json(404, { message: "Not Found", status: "404" });
const forbidden = () =>
  json(403, { message: "Resource not accessible by personal access token" });
const unprocessable = (message: string) =>
  json(422, { message, status: "422" });

const MAY_WRITE: readonly Role[] = ["write", "admin"];

function blobSource(file: FakeFile): Source {
  const text = file.binary === true ? null : file.text;
  return {
    __typename: "Blob",
    oid: blobOid(file),
    text,
    isBinary: file.binary === true,
    isTruncated: file.truncated === true,
    byteSize:
      new TextEncoder().encode(file.text).length +
      (file.truncated === true ? 1 : 0),
  };
}

/** The first `first` of a connection's nodes; GitHub answers for 1 to 100 of them. */
function page(nodes: readonly unknown[], { first }: Args): Source {
  if (typeof first !== "number" || first < 1 || first > 100)
    throw new Defect(`a connection cannot be read ${String(first)} at a time`);
  return { totalCount: nodes.length, nodes: nodes.slice(0, first) };
}

function commitSource(repository: FakeRepository, commit: FakeCommit): Source {
  const source = (other: FakeCommit) => commitSource(repository, other);
  return {
    __typename: "Commit",
    oid: commit.oid,
    tree: {
      ...treeSource(repository.tree(commit.tree) ?? new Map(), ""),
      oid: commit.tree,
    },
    parents: (args: Args) =>
      page(
        commit.parents.map((oid) =>
          source(repository.commit(oid) as FakeCommit),
        ),
        args,
      ),
    history: (args: Args) =>
      page(
        repository
          .history(commit.oid)
          .filter(
            ({ oid }) =>
              args.path === undefined ||
              repository.changed(oid, String(args.path)),
          )
          .map(source),
        args,
      ),
  };
}

/** The directory at `path` ("" for the root) of a tree of `files`, with the entries git lists in it. */
function treeSource(
  files: ReadonlyMap<string, FakeFile>,
  path: string,
): Source {
  const prefix = path === "" ? "" : `${path}/`;
  const entries = new Map<string, Source>();
  for (const [name, file] of files) {
    if (!name.startsWith(prefix)) continue;
    const [entry = "", ...below] = name.slice(prefix.length).split("/");
    const kind = file.submodule === true ? "commit" : "blob";
    const isTree = below.length > 0;
    entries.set(entry, {
      name: entry,
      type: isTree ? "tree" : kind,
      mode: Number.parseInt(isTree ? "40000" : file.mode, 8),
    });
  }
  return {
    __typename: "Tree",
    oid: NO_OBJECT,
    entries: [...entries.values()],
  };
}

/** The commit `<commit>~<count>` names: that many first parents back. */
function ancestorAt(repository: FakeRepository, expression: string): unknown {
  const match = /^([0-9a-f]{40})~(\d+)$/.exec(expression);
  if (match === null) return undefined;
  let commit = repository.commit(match[1] as string);
  for (let left = Number(match[2]); left > 0 && commit; left -= 1)
    commit = repository.commit(commit.parents[0] ?? "");
  return commit === undefined ? null : commitSource(repository, commit);
}

/** What `<commit>:<path>` names: a file, a directory, or nothing. GitHub has no object for a submodule, so it answers as for nothing. */
function objectAt(repository: FakeRepository, expression: string): unknown {
  const match = /^([0-9a-f]{40}):([^:]+)$/.exec(expression);
  if (match === null)
    throw new Defect(`the fake GitHub does not read expression ${expression}`);
  const commit = repository.commit(match[1] as string);
  const files = commit && repository.tree(commit.tree);
  if (files === undefined) return null;
  const path = match[2] as string;
  const file = files.get(path);
  if (file !== undefined)
    return file.submodule === true ? null : blobSource(file);
  return [...files.keys()].some((name) => name.startsWith(`${path}/`))
    ? treeSource(files, path)
    : null;
}

function repositorySource(repository: FakeRepository): Source {
  return {
    __typename: "Repository",
    id: repository.nodeId,
    databaseId: repository.id,
    owner: {
      __typename: repository.owner.type,
      login: repository.owner.login,
      databaseId: repository.owner.id,
    },
    ref: ({ qualifiedName }: Args) => {
      const oid = repository.refs.get(String(qualifiedName));
      if (oid === undefined) return null;
      const commit = repository.commit(oid) as FakeCommit;
      return { name: qualifiedName, target: commitSource(repository, commit) };
    },
    object: ({ oid, expression }: Args) => {
      if (typeof expression === "string") {
        const ancestor = ancestorAt(repository, expression);
        return ancestor === undefined
          ? objectAt(repository, expression)
          : ancestor;
      }
      const commit = repository.commit(String(oid));
      if (commit !== undefined) return commitSource(repository, commit);
      const file = repository.blob(String(oid));
      return file === undefined ? null : blobSource(file);
    },
  };
}

/** The answer to one checked document: what `source` holds of its selection. */
function project(
  source: unknown,
  selection: readonly Selection[] | null,
  variables: Args,
): unknown {
  if (source === null || source === undefined || selection === null)
    return source ?? null;
  if (Array.isArray(source))
    return source.map((item) => project(item, selection, variables));
  const fields = source as Source;
  const given = (argument: Argument) =>
    "variable" in argument ? variables[argument.variable] : argument.literal;
  const answer: Source = {};
  for (const part of selection) {
    if (part.kind === "fragment") {
      if (fields.__typename === part.on)
        Object.assign(answer, project(source, part.selection, variables));
      continue;
    }
    const held = fields[part.name];
    const args = Object.fromEntries(
      Object.entries(part.args).map(([name, value]) => [name, given(value)]),
    );
    const value: unknown = typeof held === "function" ? held(args) : held;
    answer[part.alias] = project(value, part.selection, variables);
  }
  return answer;
}

/** A repository route's parts: the repository, the rest of the path, and its query. */
interface Route {
  repository: FakeRepository;
  rest: string;
  query: URLSearchParams;
  request: FakeRequest;
  caller: FakeCaller;
}

type Handler = (route: Route, match: RegExpExecArray) => Response;

/** The last segment of a branch route, read as GitHub reads it. */
const refOf = (match: RegExpExecArray) =>
  `refs/heads/${decodeURIComponent(match[1] as string)}`;

const ROUTES: readonly (readonly [string, RegExp, Handler])[] = [
  ["GET", /^$/, repositoryRoute],
  ["GET", /^transfers$/, transfersRoute],
  ["GET", /^rules\/branches\/([^/]+)$/, branchRulesRoute],
  ["POST", /^rulesets$/, createRulesetRoute],
  ["GET", /^rulesets\/(\d+)$/, rulesetRoute],
  ["PUT", /^rulesets\/(\d+)$/, editRulesetRoute],
  ["POST", /^git\/trees$/, treeRoute],
  ["POST", /^git\/commits$/, commitRoute],
  ["PATCH", /^git\/refs\/heads\/(.+)$/, moveRefRoute],
  ["DELETE", /^git\/refs\/heads\/(.+)$/, deleteRefRoute],
];

function repositoryRoute({ repository, caller }: Route): Response {
  const { owner } = repository;
  return json(200, {
    id: repository.id,
    node_id: repository.nodeId,
    name: repository.name,
    full_name: `${owner.login}/${repository.name}`,
    owner: { login: owner.login, id: owner.id, type: owner.type },
    default_branch: repository.defaultBranch,
    fork: false,
    permissions: {
      admin: caller.role === "admin",
      push: MAY_WRITE.includes(caller.role),
      pull: true,
    },
  });
}

function transfersRoute({ repository }: Route): Response {
  return json(200, repository.transfers);
}

function branchRulesRoute(route: Route, match: RegExpExecArray): Response {
  const { repository, query } = route;
  const rules = repository.rulesFor(refOf(match)).map(({ type, ruleset }) => ({
    type,
    ruleset_source_type: ruleset.sourceType,
    ruleset_source:
      ruleset.sourceType === "Repository"
        ? `${repository.owner.login}/${repository.name}`
        : repository.owner.login,
    ruleset_id: ruleset.id,
  }));
  const size = Number(query.get("per_page") ?? "30");
  const at = Number(query.get("page") ?? "1");
  if (size > 100) throw new Defect("a page of rules holds at most 100");
  const next = `${ORIGIN}/repositories/${repository.id}/${route.rest}?per_page=${size}&page=${at + 1}`;
  return json(
    200,
    rules.slice((at - 1) * size, at * size),
    rules.length > at * size ? { link: `<${next}>; rel="next"` } : {},
  );
}

function rulesetBody(
  { repository, caller }: Route,
  ruleset: FakeRuleset,
): Record<string, unknown> {
  const { id, sourceType, updatedAtMs, bypass_actors, ...rest } = ruleset;
  return {
    id,
    ...rest,
    source_type: sourceType,
    updated_at: Temporal.Instant.fromEpochMilliseconds(updatedAtMs).toString({
      timeZone: caller.offset ?? "+00:00",
      fractionalSecondDigits: 3,
    }),
    // Only a caller that may edit the ruleset sees who may bypass it.
    ...(caller.role === "admin" ? { bypass_actors } : {}),
    current_user_can_bypass: repository.mayBypass(ruleset, caller.role)
      ? "always"
      : "never",
  };
}

function rulesetRoute(route: Route, match: RegExpExecArray): Response {
  const ruleset = route.repository.rulesets.find(
    ({ id }) => id === Number(match[1]),
  );
  return ruleset === undefined
    ? notFound()
    : json(200, rulesetBody(route, ruleset));
}

const RULESET_KEYS = [
  "name",
  "target",
  "enforcement",
  "bypass_actors",
  "conditions",
  "rules",
];

/** The fields a ruleset request writes; one this fake does not know is a defect. */
function definitionOf(body: Record<string, unknown>): RulesetDefinition {
  const unknown = Object.keys(body).find((key) => !RULESET_KEYS.includes(key));
  if (unknown !== undefined)
    throw new Defect(`a ruleset has no field ${unknown} to write`);
  return body as unknown as RulesetDefinition;
}

function createRulesetRoute(route: Route): Response {
  if (route.caller.role !== "admin") return forbidden();
  return json(
    201,
    rulesetBody(
      route,
      route.repository.addRuleset(definitionOf(route.request.body)),
    ),
  );
}

function editRulesetRoute(route: Route, match: RegExpExecArray): Response {
  if (route.caller.role !== "admin") return forbidden();
  return json(
    200,
    rulesetBody(
      route,
      route.repository.editRuleset(
        Number(match[1]),
        definitionOf(route.request.body),
      ),
    ),
  );
}

/** A tree entry as a file, when it is one this fake can write. */
function treeEntry(entry: unknown): [string, FakeFile] | null {
  if (
    !isRecord(entry) ||
    entry.mode !== "100644" ||
    entry.type !== "blob" ||
    typeof entry.path !== "string" ||
    typeof entry.content !== "string" ||
    Object.keys(entry).length !== 4
  )
    return null;
  return [entry.path, { mode: entry.mode, text: entry.content }];
}

function treeRoute({ repository, caller, request }: Route): Response {
  if (!MAY_WRITE.includes(caller.role)) return forbidden();
  const { base_tree, tree, ...others } = request.body;
  if (Object.keys(others).length > 0 || !Array.isArray(tree))
    throw new Defect("a tree request holds base_tree and tree only");
  const entries = tree.map(treeEntry);
  if (entries.length === 0 || entries.includes(null))
    return unprocessable("Invalid tree info");
  const base =
    base_tree === undefined ? new Map() : repository.tree(String(base_tree));
  if (base === undefined) return unprocessable("base_tree is not a tree oid");
  const oid = repository.addTree(
    new Map([...base, ...(entries as [string, FakeFile][])]),
  );
  return json(201, { sha: oid, truncated: false });
}

const SIGNED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function isSignature(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.email === "string" &&
    SIGNED_AT.test(String(value.date))
  );
}

function commitRoute({ repository, caller, request }: Route): Response {
  if (!MAY_WRITE.includes(caller.role)) return forbidden();
  const { message, tree, parents, author, committer, ...others } = request.body;
  if (Object.keys(others).length > 0)
    throw new Defect(`a commit request holds no ${Object.keys(others)[0]}`);
  if (repository.tree(String(tree)) === undefined)
    return unprocessable("Tree SHA does not exist");
  if (
    !Array.isArray(parents) ||
    parents.some((oid) => repository.commit(String(oid)) === undefined)
  )
    return unprocessable("Parent SHA does not exist or is not a commit object");
  if (!isSignature(author) || !isSignature(committer))
    return unprocessable("Invalid request. The date is not a timestamp");
  const oid = repository.addCommit({
    tree: String(tree),
    parents: parents.map(String),
    message: String(message),
    signature: author,
  });
  return json(201, { sha: oid, tree: { sha: tree } });
}

function moveRefRoute(route: Route, match: RegExpExecArray): Response {
  const { sha, force } = route.request.body;
  return refAnswer(route, match, String(sha), force === true, 200);
}

function deleteRefRoute(route: Route, match: RegExpExecArray): Response {
  return refAnswer(route, match, NO_OBJECT, true, 204);
}

function refAnswer(
  { repository, caller }: Route,
  match: RegExpExecArray,
  after: string,
  force: boolean,
  status: number,
): Response {
  if (!MAY_WRITE.includes(caller.role)) return forbidden();
  const ref = refOf(match);
  if (!repository.refs.has(ref))
    return unprocessable("Reference does not exist");
  const refusal = repository.moveRef(ref, after, { force, role: caller.role });
  if (refusal !== null) return unprocessable(refusal.message);
  return status === 204
    ? new Response(null, { status })
    : json(status, { ref, object: { sha: after, type: "commit" } });
}

/** The single ref update an `updateRefs` input holds, held to its declared fields. */
function refUpdate(input: unknown): {
  repositoryId: string;
  update: Record<string, unknown>;
} {
  const updates = isRecord(input) ? input.refUpdates : undefined;
  const [update, ...more] = Array.isArray(updates) ? updates : [];
  if (!isRecord(input) || !isRecord(update) || more.length > 0)
    throw new Defect("updateRefs takes one ref update here");
  const known = ["name", "beforeOid", "afterOid", "force"];
  const unknown =
    Object.keys(update).find((key) => !known.includes(key)) ??
    Object.keys(input).find(
      (key) => !["repositoryId", "refUpdates"].includes(key),
    );
  if (unknown !== undefined)
    throw new Defect(`updateRefs takes no field ${unknown}`);
  const { afterOid, beforeOid = NO_OBJECT } = update;
  if (![afterOid, beforeOid].every(isGitObjectId))
    throw new Defect("updateRefs takes its commits as object IDs");
  return { repositoryId: String(input.repositoryId), update };
}

export class FakeGitHub {
  readonly #repositories: FakeRepository[];
  readonly #callers: Readonly<Record<string, FakeCaller>>;
  readonly requests: FakeRequest[] = [];
  /** Requests no GitHub route or document answers, and other misuse. */
  readonly defects: unknown[] = [];
  /** Stands between a request and its answer: a test loses, delays or replaces it here. */
  hook:
    | ((
        request: FakeRequest,
        serve: () => Response,
      ) => Response | Promise<Response>)
    | null = null;

  constructor(
    repositories: readonly FakeRepository[],
    callers: Readonly<Record<string, FakeCaller>>,
  ) {
    this.#repositories = [...repositories];
    this.#callers = callers;
  }

  readonly fetch = async (
    url: string,
    init: RequestInit,
  ): Promise<Response> => {
    init.signal?.throwIfAborted();
    const request = this.#read(url, init);
    this.requests.push(request);
    const serve = () => this.#serve(request);
    try {
      return await (this.hook === null ? serve() : this.hook(request, serve));
    } catch (error) {
      if (error instanceof Defect) this.defects.push(error);
      throw error;
    }
  };

  /** The operations asked for so far, each GraphQL one by its name and each other by its method and route. */
  operations(): string[] {
    return this.requests.map(
      ({ operation, method, route }) =>
        operation ?? `${method} ${route.split("?")[0]}`,
    );
  }

  #read(url: string, init: RequestInit): FakeRequest {
    const token = new Headers(init.headers)
      .get("authorization")
      ?.replace(/^Bearer /, "");
    const body: unknown =
      typeof init.body === "string" ? JSON.parse(init.body) : {};
    const query = isRecord(body) ? body.query : undefined;
    return {
      method: init.method ?? "GET",
      route: url.startsWith(`${ORIGIN}/`) ? url.slice(ORIGIN.length + 1) : url,
      operation:
        typeof query === "string"
          ? (/^\s*\w+\s+(\w+)/.exec(query)?.[1] ?? "unnamed")
          : null,
      body: isRecord(body) ? body : {},
      caller: token === undefined ? undefined : this.#callers[token],
      signal: init.signal ?? undefined,
    };
  }

  #serve(request: FakeRequest): Response {
    const { caller, method, route } = request;
    if (caller === undefined)
      return json(401, { message: "Bad credentials", status: "401" });
    if (method === "POST" && route === "graphql")
      return this.#graphql(request, caller);
    const path = new URL(route, `${ORIGIN}/`);
    const match =
      /^\/(?:repos\/([^/]+\/[^/]+)|repositories\/(\d+))(?:\/(.*))?$/.exec(
        path.pathname,
      );
    const rest = match?.[3] ?? "";
    for (const [verb, pattern, handler] of ROUTES) {
      const found = verb === method ? pattern.exec(rest) : null;
      if (match === null || found === null) continue;
      const repository = this.#visible(caller, true, match[1], match[2]);
      return repository === undefined
        ? notFound()
        : handler(
            { repository, rest, query: path.searchParams, request, caller },
            found,
          );
    }
    throw new Defect(`the fake GitHub has no route ${method} ${route}`);
  }

  /** The repository a caller sees under a name or an ID; a former name redirects when `renamed` is followed. */
  #visible(
    caller: FakeCaller,
    renamed: boolean,
    slug: string | undefined,
    id?: string,
  ): FakeRepository | undefined {
    if (caller.role === "none") return undefined;
    const named = (repository: FakeRepository, name: string) =>
      `${repository.owner.login}/${name}`.toLowerCase() === slug?.toLowerCase();
    const found =
      this.#repositories.find(
        (repository) =>
          String(repository.id) === id || named(repository, repository.name),
      ) ??
      this.#repositories.find(
        (repository) =>
          renamed &&
          repository.formerNames.some((name) => named(repository, name)),
      );
    if (found !== undefined || id === undefined) return found;
    // GitHub knows every repository of the namespace, though a test seeds
    // only the ones it reads. A repository asked by its ID exists with no
    // transfer history unless the test gave it one.
    const made = new FakeRepository({
      id: Number(id),
      name: `repository-${id}`,
      owner: { login: "example-owner", id: 9001 },
    });
    this.#repositories.push(made);
    return made;
  }

  #graphql(request: FakeRequest, caller: FakeCaller): Response {
    const { query, variables, ...others } = request.body;
    if (typeof query !== "string" || Object.keys(others).length > 0)
      throw new Defect("a GraphQL request holds a query and its variables");
    const values = isRecord(variables) ? variables : {};
    const document = readDocument(query, SCHEMA, values);
    const errors: GraphQLError[] = [];
    if (document.operation === "mutation")
      return this.#mutate(document, values, caller);
    const root: Source = {
      repository: ({ owner, name, followRenames }: Args) => {
        const slug = `${String(owner)}/${String(name)}`;
        const found = this.#visible(caller, followRenames !== false, slug);
        if (found !== undefined) return repositorySource(found);
        errors.push({
          type: "NOT_FOUND",
          path: ["repository"],
          message: `Could not resolve to a Repository with the name '${slug}'.`,
        });
        return null;
      },
    };
    const data = project(root, document.selection, values);
    return json(200, errors.length === 0 ? { data } : { data, errors });
  }

  #mutate(
    document: GraphQLDocument,
    values: Args,
    caller: FakeCaller,
  ): Response {
    const refusal = this.#updateRefs(values.input, caller);
    if (refusal === null)
      return json(200, {
        data: project(
          { updateRefs: { clientMutationId: null } },
          document.selection,
          values,
        ),
      });
    // A lost compare-and-swap has no type and no data at all.
    if (refusal.type === undefined)
      return json(200, { errors: [{ message: refusal.message }] });
    return json(200, {
      data: { updateRefs: null },
      errors: [{ ...refusal, path: ["updateRefs"] }],
    });
  }

  #updateRefs(input: unknown, caller: FakeCaller): RefRefusal | null {
    const { repositoryId, update } = refUpdate(input);
    const repository = this.#repositories.find(
      ({ nodeId }) => nodeId === repositoryId,
    );
    if (repository === undefined || caller.role === "none")
      return {
        type: "NOT_FOUND",
        message: `Could not resolve to a node with the global id of '${repositoryId}'`,
      };
    if (!MAY_WRITE.includes(caller.role))
      return {
        type: "FORBIDDEN",
        message: `${caller.login} does not have the correct permissions to execute \`UpdateRefs\``,
      };
    return repository.moveRef(String(update.name), String(update.afterOid), {
      ...(update.beforeOid === undefined
        ? {}
        : { before: String(update.beforeOid) }),
      force: update.force === true,
      role: caller.role,
    });
  }
}
