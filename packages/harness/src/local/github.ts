// Scope: how a local run reads GitHub: through the repository's governed
// transport (ADR-0021), bundled from its one source in `plugin/shared/`, so
// every read asks the machine's shared budget, is recorded in its cost ledger
// and fails as a closed class. Only the public API is ever asked, because a
// person's public credential may go nowhere else.
import childProcess from "node:child_process";
import type { GitHubApi } from "@jig/hub/source-bindings";
import {
  credentialKey,
  defaultGovernor,
} from "../../../../plugin/shared/outbound/budget.ts";
import { githubFetchTransport } from "../../../../plugin/shared/outbound/github-fetch.ts";
import { recordCall } from "../../../../plugin/shared/outbound/ledger.ts";
import { type Environment, personEnv } from "../agent-env.ts";
import type { InstallationRecord } from "../record.ts";
import { errorName } from "../refusal.ts";
import { fields, parseJson } from "../shape.ts";

/** The one forge a local run is admitted on, and the one address its API has. */
export const GITHUB = "github.com";
export const GITHUB_API = "https://api.github.com";

/** What one read came to: the answer's JSON and headers, or why there is none. */
export type Answer =
  | { readonly ok: true; readonly body: unknown; readonly headers: Headers }
  | {
      readonly ok: false;
      /** GitHub said "not found", which it also says of what the credential may not see. */
      readonly isMissing: boolean;
      readonly reason: string;
    };

/** The governed transport, and the one read the admission makes beside the registry's. */
export interface GitHub {
  readonly api: GitHubApi;
  /** Whether the credential is an App installation's, which answers for itself. */
  readonly isInstallation: boolean;
  get(path: string, deadlineAt: number): Promise<Answer>;
  /** The repository, `owner/name`, each GraphQL node is in, or why one cannot be told. */
  homesOf(
    nodes: readonly string[],
    deadlineAt: number,
  ): Promise<
    | { readonly ok: true; readonly value: readonly string[] }
    | { readonly ok: false; readonly reason: string }
  >;
}

const HOMES = `query JigNodeHomes($ids: [ID!]!) {
  nodes(ids: $ids) {
    __typename
    ... on Repository { nameWithOwner }
    ... on RepositoryNode { repository { nameWithOwner } }
    ... on PullRequestReviewThread { repository { nameWithOwner } }
    ... on Label { repository { nameWithOwner } }
    ... on Milestone { repository { nameWithOwner } }
  }
}`;
/**
 * The repository of the issue or pull request behind each item of a project
 * board. It is a read of its own because GitHub answers it only to a token
 * that may read projects, which most runs have no use for.
 */
const ITEM_HOMES = `query JigItemHomes($ids: [ID!]!) {
  nodes(ids: $ids) {
    __typename
    ... on ProjectV2Item {
      content { ... on RepositoryNode { repository { nameWithOwner } } }
    }
  }
}`;
/** The most nodes one read may name. */
const MOST_NODES = 100;
/** What a write may name that is in no repository: an account, or an account's project board, whose items are each proven. */
const ACCOUNTS = new Set([
  "User",
  "Bot",
  "Mannequin",
  "Organization",
  "Team",
  "ProjectV2",
]);

const ITEM = "ProjectV2Item";
const UNSHOWN =
  "GitHub does not show which repository everything it names is in";

const typeOf = (node: unknown): unknown => {
  const read = fields(node, "node");
  return read.ok ? read.value.__typename : undefined;
};

/** The issue or pull request a board's item stands for. */
const contentOf = (node: unknown): unknown => {
  const read = fields(node, "node");
  return read.ok ? read.value.content : undefined;
};

/** The repository a node of the answer is in, null for an account, undefined when it cannot be told. */
function homeOf(node: unknown): string | null | undefined {
  const read = fields(node, "node");
  if (!read.ok) return undefined;
  const { __typename: type, nameWithOwner, repository } = read.value;
  if (typeof type === "string" && ACCOUNTS.has(type)) return null;
  if (typeof nameWithOwner === "string") return nameWithOwner;
  const home = fields(repository, "repository");
  const name = home.ok ? home.value.nameWithOwner : undefined;
  return typeof name === "string" ? name : undefined;
}

/** What the transport reaches outside itself; a test gives its own. */
export type Transport = Pick<
  Parameters<typeof githubFetchTransport>[0],
  "fetch" | "governor" | "record" | "now" | "wait"
>;

/** The machine's own transport: its shared budget, its ledger and its network. */
export const machineTransport = (): Transport => ({
  // A redirect names another repository or another address, and an environment
  // variable can turn certificate checks off; neither holds here.
  fetch: (url, init) =>
    fetch(url, {
      ...init,
      redirect: "manual",
      tls: { rejectUnauthorized: true },
    } as BunFetchRequestInit),
  governor: defaultGovernor(),
  record: recordCall,
});

/** GitHub as the holder of `token` sees it; `signal` ends every read still waiting. */
export function githubAs(
  token: string,
  transport: Transport,
  signal: AbortSignal = new AbortController().signal,
): GitHub {
  const api = githubFetchTransport({
    ...transport,
    baseUrl: GITHUB_API,
    token: () => token,
    credential: credentialKey("github", token),
    caller: "harness/local-run",
  });
  /** What GitHub answers for each of `ids`, in their order. */
  const nodesOf = async (
    query: string,
    ids: readonly string[],
    deadlineAt: number,
  ): Promise<
    | { readonly ok: true; readonly value: readonly unknown[] }
    | { readonly ok: false; readonly reason: string }
  > => {
    const called = await api.graphql({
      query,
      variables: { ids },
      signal,
      deadlineAt,
    });
    if (!called.ok)
      return {
        ok: false,
        reason: `${called.failure.code}: ${called.failure.reason.replace(/\p{Cc}+/gu, " ")}`,
      };
    const read = fields(called.value, "data");
    const found = read.ok ? read.value.nodes : undefined;
    return Array.isArray(found) && found.length === ids.length
      ? { ok: true, value: found }
      : { ok: false, reason: UNSHOWN };
  };
  return {
    api,
    isInstallation: token.startsWith("ghs_"),
    homesOf: async (nodes, deadlineAt) => {
      const ids = [...new Set(nodes)];
      if (ids.length > MOST_NODES)
        return { ok: false, reason: "it names too many things to look up" };
      const read = await nodesOf(HOMES, ids, deadlineAt);
      if (!read.ok) return read;
      const items = ids.filter((_, at) => typeOf(read.value[at]) === ITEM);
      const behind =
        items.length === 0
          ? { ok: true as const, value: [] }
          : await nodesOf(ITEM_HOMES, items, deadlineAt);
      if (!behind.ok) return behind;
      const homes = [
        ...read.value.filter((node) => typeOf(node) !== ITEM).map(homeOf),
        ...behind.value.map((node) => homeOf(contentOf(node))),
      ];
      return homes.length === ids.length && !homes.includes(undefined)
        ? { ok: true, value: homes.filter((home) => typeof home === "string") }
        : { ok: false, reason: UNSHOWN };
    },
    get: async (path, deadlineAt) => {
      const called = await api.rest({ path, signal, deadlineAt });
      if (!called.ok)
        return {
          ok: false,
          isMissing: called.failure.code === "not-found",
          reason: `${called.failure.code}: ${called.failure.reason.replace(/\p{Cc}+/gu, " ")}`,
        };
      const read = parseJson(
        called.value.body,
        (value) => ({ ok: true, value }),
        "answer",
      );
      return read.ok
        ? { ok: true, body: read.value, headers: called.value.headers }
        : { ok: false, isMissing: false, reason: "the answer is not JSON" };
    },
  };
}

const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const GH_MS = 5_000;

/** Why gh gave no token; what it printed may hold one, so only how it ended is said. */
function ghFailure(run: childProcess.SpawnSyncReturns<string>): string {
  if (run.error !== undefined) return errorName(run.error);
  if (run.signal !== null) return `ended by ${run.signal}`;
  return run.status === 0 ? "it printed no token" : `exit status ${run.status}`;
}

/** The person's own token for public GitHub, from the variables gh reads it from or from the recorded gh; or why there is none. */
export function githubToken(
  programs: InstallationRecord["programs"],
  cwd: string,
  env: Environment,
): { readonly token: string } | { readonly missing: string } {
  // The same one gh takes, so the proof is made as whoever does the work.
  const name = env.GH_TOKEN ? "GH_TOKEN" : "GITHUB_TOKEN";
  const named = env[name];
  if (named)
    return TOKEN.test(named)
      ? { token: named }
      : { missing: `${name} is set, but to nothing that can be a token` };
  if (programs.gh === undefined)
    return { missing: "GH_TOKEN is not set and no gh is installed" };
  const run = childProcess.spawnSync(
    programs.gh,
    ["auth", "token", "--hostname", GITHUB],
    {
      cwd,
      env: personEnv(env),
      encoding: "utf8",
      timeout: GH_MS,
      maxBuffer: 1 << 16,
      shell: false,
      windowsHide: true,
    },
  );
  const token = run.status === 0 ? run.stdout.trim() : "";
  return TOKEN.test(token)
    ? { token }
    : {
        missing: `gh gave no token (${ghFailure(run)}); \`gh auth status --hostname ${GITHUB}\` may say why`,
      };
}
