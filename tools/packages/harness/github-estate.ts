// Scope: what public GitHub shows of one owner to the harness's local runs:
// the repository a checkout names, the owner's registry with its protected
// branch, the organization's properties and memberships, and forks. The
// repositories and the registry are the source-binding suite's strict fake;
// this adds only the routes the search for a registry reads.
import type { OperatorStatement } from "../../../packages/harness/src/local/registries.ts";
import {
  type GitHub,
  githubAs,
  type Transport,
} from "../../../packages/harness/src/local/github.ts";
import { parseRegistryConfiguration } from "../../../packages/hub/src/adapters/source-bindings/registry-configuration.ts";
import type { ModeRecord } from "../../../packages/hub/src/core/source-bindings/mode-record.ts";
import { sha256Hex } from "../../../packages/hub/src/core/source-bindings/digest.ts";
import { recordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { CallRecord } from "../../../plugin/shared/outbound/ledger.ts";
import {
  FakeGitHub,
  type FakeRequest,
} from "../source-bindings/fake-github.ts";
import {
  type FakeFile,
  FakeRepository,
  type Role,
} from "../source-bindings/fake-repository.ts";
import { seed } from "../source-bindings/github-registry.ts";

export const OWNER = { login: "acme", id: 9001 };
export const APP = { owner: OWNER.login, name: "app", id: 1001 };
export const REGISTRY = ".jig-hub-authority";
/** A person's token, and an App installation's, which GitHub tells apart by how it begins. */
export const PERSON = "gho_the_person";
export const INSTALLATION = "ghs_the_app";

const json = (status: number, body: unknown, headers = {}): Response =>
  Response.json(body, { status, headers });
const NOT_FOUND = { message: "Not Found", status: "404" };

/** Whether a writer asks which repositories the nodes it writes to are in. */
const asksHomes = ({ route, body }: FakeRequest): boolean =>
  route === "graphql" && JSON.stringify(body).includes("JigNodeHomes");

const asksLabels = ({ route, body }: FakeRequest): boolean =>
  route === "graphql" && JSON.stringify(body).includes("JigFilingLabels");
/** The node ID the fake gives a label, which holds its name. */
export const labelId = (name: string): string =>
  `LA_${Buffer.from(name).toString("base64url")}`;

/** The file's text of an operator who keeps the owner's registry at `repository`. */
export const NAMED = (repository = REGISTRY, repositoryId = 4004) => ({
  registries: [
    {
      forgeId: "github.com",
      owner: OWNER.login,
      ownerId: String(OWNER.id),
      repository,
      repositoryId: String(repositoryId),
      branch: "main",
    },
  ],
});

/** The entry of an owner who has no registry, whom the operator says so of. */
export const NO_REGISTRY = {
  forgeId: "github.com" as const,
  owner: OWNER.login,
  ownerId: String(OWNER.id),
};

/** What an operator said, as the harness reads it from their file. */
export function said({
  registries = [],
  ownersWithoutRegistry = [],
}: {
  registries?: readonly unknown[];
  ownersWithoutRegistry?: OperatorStatement["ownersWithoutRegistry"];
}): OperatorStatement {
  const read = parseRegistryConfiguration({ registries });
  if (!read.ok) throw new Defect(read.problem);
  return {
    file: "registries.json",
    registries: read.value,
    ownersWithoutRegistry,
  };
}

/** A change of the record of `APP`: its new fields, or null for a deletion of the file. */
export type Edit = Partial<ModeRecord> | null;

export class Estate {
  readonly repositories: FakeRepository[] = [];
  readonly fake: FakeGitHub;
  readonly calls: CallRecord[] = [];
  /** What each route answers in place of its usual answer. */
  readonly answers = new Map<string, () => Response>();
  /** The property values of the owner's repositories. */
  properties: unknown = [];
  /** Who may set the registry property's values. */
  editableBy: string | null = "org_actors";
  scopes = "gist, read:org, repo";
  /** Whom the token of a person belongs to. */
  account: Record<string, unknown> = { ...OWNER };
  /** The numbers that GitHub answers 404 for. */
  readonly absent = new Set<number>();
  /** The head repository of each pull request of `APP`, `APP` itself unless set: its slug, or null for a deleted fork. */
  readonly heads = new Map<number, string | null>();
  /** The files at each pull request's head commit, empty unless set. */
  readonly headFiles = new Map<
    number,
    Readonly<Record<string, string | FakeFile>>
  >();
  /** An explicit `head.sha` for a pull request, for tests of missing or broken commits. */
  readonly headShas = new Map<number, string | null>();
  /** The nodes GitHub shows a writer who asks where what it names is, or what answers for the IDs asked about. */
  nodes: unknown[] | ((ids: readonly string[]) => unknown[]) = [];
  /** The open pull requests GitHub lists of every repository. */
  pulls: unknown[] = [];
  /** What a repository was forked from, by its name. */
  readonly parents = new Map<string, string>();
  /** The files on default branches, each by `owner/name:path`; any other path is not there. */
  readonly branchFiles = new Map<string, string>();
  /** What GitHub answers for the label IDs a filing sets. */
  labels = (ids: readonly string[]): unknown[] =>
    ids.map((id) => ({
      name: Buffer.from(id.slice(3), "base64url").toString("utf8"),
    }));
  readonly #ownerType: "Organization" | "User";

  constructor(
    options: { ownerType?: "Organization" | "User"; role?: Role } = {},
  ) {
    const { ownerType = "Organization", role = "admin" } = options;
    this.#ownerType = ownerType;
    this.repository(APP.name, APP.id);
    this.fake = new FakeGitHub(this.repositories, {
      [PERSON]: { ...OWNER, role },
      [INSTALLATION]: { login: "acme-app[bot]", id: 9009, role },
    });
    this.fake.hook = (request, serve) =>
      this.answers.get(request.route)?.() ?? this.#answer(request, serve);
  }

  /** A further repository of `owner`. */
  repository(
    name: string,
    id: number,
    owner: { login: string; id: number } = OWNER,
  ): FakeRepository {
    const made = new FakeRepository({
      id,
      name,
      owner: { ...owner, type: this.#ownerType },
    });
    this.repositories.push(made);
    return made;
  }

  /** A registry of the owner, protected unless asked otherwise, whose branch holds `trees` in turn. */
  registry(
    trees: readonly Record<string, string>[],
    options: { name?: string; id?: number; protected?: boolean } = {},
  ): FakeRepository {
    const made = this.repository(options.name ?? REGISTRY, options.id ?? 4004);
    if (options.protected !== false) made.addRuleset();
    seed(made, trees);
    return made;
  }

  /** An operator's true statement: the conventional registry when the owner keeps one, else that there is none. */
  stated(): OperatorStatement {
    return this.repositories.some(({ name }) => name === REGISTRY)
      ? said(NAMED())
      : said({ ownersWithoutRegistry: [NO_REGISTRY] });
  }

  #nodeHomes(request: FakeRequest): Response {
    const { variables } = request.body as { variables: { ids: string[] } };
    const { nodes } = this;
    return json(200, {
      data: {
        nodes: typeof nodes === "function" ? nodes(variables.ids) : nodes,
      },
    });
  }

  #answer(
    request: FakeRequest,
    serve: () => Response,
  ): Response | Promise<Response> {
    const { route, method } = request;
    if (asksHomes(request)) return this.#nodeHomes(request);
    if (asksLabels(request)) {
      const { variables } = request.body as { variables: { ids: string[] } };
      return json(200, { data: { nodes: this.labels(variables.ids) } });
    }
    if (method !== "GET") return serve();
    if (route.endsWith("/properties/values")) return json(200, this.properties);
    if (
      route === `orgs/${OWNER.login}/properties/schema/jig_authority_registry`
    )
      return json(200, {
        property_name: "jig_authority_registry",
        value_type: "string",
        values_editable_by: this.editableBy,
      });
    const file = /^repos\/([^/]+\/[^/]+)\/contents\/([^?]+)\?ref=main$/.exec(
      route,
    );
    if (file !== null) return this.#branchFile(`${file[1]}:${file[2]}`);
    const numbered = /^repos\/acme\/app\/(pulls|issues)\/(\d+)$/.exec(route);
    if (numbered !== null)
      return this.#numbered(numbered[1] === "issues", Number(numbered[2]));
    if (/^repos\/[^/]+\/[^/]+\/pulls\?/.test(route))
      return json(200, this.pulls);
    if (route === "user")
      return json(200, this.account, { "x-oauth-scopes": this.scopes });
    const parent = this.parents.get(route.replace(/^repos\//, ""));
    const answer = serve();
    return parent === undefined ? answer : withParent(answer, parent);
  }

  /** A file of a default branch, as the contents API gives it. */
  #branchFile(at: string): Response {
    const text = this.branchFiles.get(decodeURIComponent(at));
    if (text === undefined) return json(404, NOT_FOUND);
    const bytes = Buffer.from(text);
    return json(200, {
      type: "file",
      encoding: "base64",
      size: bytes.length,
      content: bytes.toString("base64").replace(/.{60}/g, "$&\n"),
    });
  }

  /** An issue or a pull request of `APP`. */
  #numbered(isIssue: boolean, number: number): Response {
    if (this.absent.has(number)) return json(404, NOT_FOUND);
    if (isIssue) return json(200, { number });
    const head = this.heads.has(number) ? this.heads.get(number) : "acme/app";
    if (head === null) return json(200, { head: { sha: null, repo: null } });
    const [login = "", name = ""] = (head ?? "").split("/");
    const sha = this.headShas.has(number)
      ? this.headShas.get(number)
      : this.#headCommit(head ?? "", number);
    return json(200, {
      head: { sha, repo: { name, owner: { login } } },
    });
  }

  /** The head commit of pull request `number` in `slug`, seeded on demand from `headFiles`. */
  #headCommit(slug: string, number: number): string {
    const repo = this.repositories.find(
      (candidate) =>
        `${candidate.owner.login}/${candidate.name}`.toLowerCase() ===
        slug.toLowerCase(),
    );
    if (repo === undefined) return "a".repeat(40);
    const files = new Map<string, FakeFile>(
      Object.entries(this.headFiles.get(number) ?? {}).map(([path, file]) => [
        path,
        typeof file === "string" ? { mode: "100644", text: file } : file,
      ]),
    );
    const tree = repo.addTree(files);
    return repo.addCommit({
      tree,
      parents: [],
      message: `head of pull request ${number}`,
      signature: {
        name: "t",
        email: "t@example.com",
        date: "2026-01-01T00:00:00Z",
      },
    });
  }

  /** Makes GitHub say "not found" of a repository, as it does of one the caller may not see. */
  hide(slug: string): void {
    this.answers.set(`repos/${slug}`, () => json(404, NOT_FOUND));
  }

  /** GitHub as the holder of `token` sees it, through the governed transport. */
  github(token = PERSON, transport: Partial<Transport> = {}): GitHub {
    return githubAs(token, {
      ...transport,
      fetch: this.fake.fetch,
      record: (call) => this.calls.push(call),
      wait: () => Promise.resolve(),
    });
  }
}

/** The repository `answer` describes, as a fork of `parent`. */
async function withParent(answer: Response, parent: string): Promise<Response> {
  const [login, name] = parent.split("/");
  return json(answer.status, {
    ...((await answer.json()) as Record<string, unknown>),
    fork: true,
    ...(name === undefined ? {} : { parent: { name, owner: { login } } }),
  });
}

/** The files of a registry after each edit of the record of `APP`, each record linked to the one before. */
export async function records(
  ...edits: readonly Edit[]
): Promise<Record<string, string>[]> {
  const trees: Record<string, string>[] = [{ "README.md": "Records.\n" }];
  let before: string | null = null;
  for (const edit of edits) {
    if (edit === null) {
      trees.push({ "README.md": "Records.\n" });
      continue;
    }
    const text: string = recordText({
      priorDigest: before === null ? null : await sha256Hex(before),
      ...edit,
    });
    before = text;
    trees.push({ "README.md": "Records.\n", [`repos/${APP.id}.json`]: text });
  }
  return trees;
}

export const UNMANAGED: Partial<ModeRecord> = {
  mode: "unmanaged",
  pinnedInstanceId: null,
};
