// Scope: proving that a repository is not managed by a hub before anything is
// done to it with a person's own credentials. Three proofs exist: the owner's
// registry says so for this repository; the registry can be read and holds
// neither a record of the repository nor a default; or a credential shown to
// see every repository of the owner finds no registry. Anything else, every
// error and every doubt included, is not a proof.
import type { Answer, ForgeReader } from "./forge.ts";
import { modeOf, recordPathOf } from "./mode-record.ts";
import type { Remote } from "./remotes.ts";
import { type Refusal, refuse } from "./refusal.ts";
import {
  closed,
  listOf,
  literal,
  text,
  whole,
  type Fields,
  fields,
} from "./shape.ts";

const REGISTRY = ".jig-hub-authority";
const NAMESPACE_DEFAULT = "org-default.json";

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

/** An answer's status, or why there was none. */
const told = (answer: Answer): string =>
  "unanswered" in answer
    ? `no answer (${answer.unanswered})`
    : `status ${answer.status}${answer.unreadable === undefined ? "" : `, ${answer.unreadable}`}`;

const statusOf = (answer: Answer): number =>
  "unanswered" in answer ? 0 : answer.status;

/** The named fields of an answer's object: a forge may add others at any time. */
function picked(value: unknown, names: readonly string[]): Fields {
  const read = fields(value, "answer");
  if (!read.ok) return {};
  return Object.fromEntries(
    names.flatMap((name) =>
      Object.hasOwn(read.value, name) ? [[name, read.value[name]]] : [],
    ),
  );
}

const bodyOf = (answer: Answer): unknown =>
  "unanswered" in answer ? undefined : answer.body;

const isName = (a: unknown, b: string): boolean =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

const REPOSITORY = closed({ id: whole(1), name: text(/./), owner: fields });

interface Repository {
  readonly id: number;
  readonly isOrganization: boolean;
}

/** The forge's own facts about `owner/name`, when it shows exactly that repository. */
async function repositoryAt(
  forge: ForgeReader,
  owner: string,
  name: string,
): Promise<{ readonly answer: Answer; readonly found?: Repository }> {
  const answer = await forge.get(`/repos/${owner}/${name}`);
  if (statusOf(answer) !== 200) return { answer };
  const read = REPOSITORY(
    picked(bodyOf(answer), ["id", "name", "owner"]),
    "repository",
  );
  if (
    !read.ok ||
    !isName(read.value.name, name) ||
    !isName(read.value.owner.login, owner)
  )
    return { answer };
  return {
    answer,
    found: {
      id: read.value.id,
      isOrganization: read.value.owner.type === "Organization",
    },
  };
}

const CONTENT = closed({
  type: literal("file"),
  encoding: literal("base64"),
  content: text(/^[A-Za-z0-9+/=\s]*$/),
});

/** The text of a file the forge answered with. */
function fileText(answer: Answer): string | undefined {
  const read = CONTENT(
    picked(bodyOf(answer), ["type", "encoding", "content"]),
    "content",
  );
  return read.ok
    ? Buffer.from(read.value.content.replace(/\s+/g, ""), "base64").toString(
        "utf8",
      )
    : undefined;
}

/** The first two proofs, from a registry that can be read. */
async function registryProblem(
  forge: ForgeReader,
  owner: string,
  where: string,
  repositoryId: number,
): Promise<Refusal | undefined> {
  const path = recordPathOf(repositoryId);
  if (!path.ok) return path;
  const contents = `/repos/${owner}/${REGISTRY}/contents`;
  const listing = await forge.get(contents);
  // A credential that may not read files gets 404 for each of them, as for one
  // that is not there; the top of a registry that holds anything always exists.
  if (statusOf(listing) !== 200 || !Array.isArray(bodyOf(listing)))
    return unverified(
      `${where}: the files of its owner's registry could not be listed (${told(listing)})`,
    );
  const record = await forge.get(`${contents}/${path.value}`);
  if (statusOf(record) === 200) {
    const mode = modeOf(fileText(record) ?? "");
    if (!mode.ok) return unverified(`${where}: ${mode.reason}`);
    return mode.value === "unmanaged"
      ? undefined
      : unverified(
          `${where} is managed by a hub, so its work is the dispatcher's and not a local run's`,
        );
  }
  if (statusOf(record) !== 404)
    return unverified(
      `${where}: its owner's registry did not answer for it (${told(record)})`,
    );
  const fallback = await forge.get(`${contents}/${NAMESPACE_DEFAULT}`);
  return statusOf(fallback) === 404
    ? undefined
    : unverified(
        `${where}: its owner's registry holds no record of it, and the owner's default could not be ruled out (${told(fallback)})`,
      );
}

const INSTALLATION = closed({
  repository_selection: literal("all"),
  repositories: listOf(fields, 1, 1),
});
const MEMBERSHIP = closed({
  state: literal("active"),
  role: literal("admin"),
  organization: fields,
});

/** Whether a credential was shown to see every repository of an owner, and the answer that decided it. */
interface Sight {
  readonly isFull: boolean;
  readonly answer: Answer;
}

/** Whether an App's installation covers every repository of `owner`. */
function isFullInstallation(answer: Answer, owner: string): boolean {
  if (statusOf(answer) !== 200) return false;
  const read = INSTALLATION(
    picked(bodyOf(answer), ["repository_selection", "repositories"]),
    "installation",
  );
  if (!read.ok) return false;
  const account = fields(read.value.repositories[0]?.owner, "owner");
  return account.ok && isName(account.value.login, owner);
}

/** Whether the credential is an organization owner's and carries the whole `repo` scope. */
function isOwnerWithFullScope(answer: Answer, owner: string): boolean {
  if ("unanswered" in answer || answer.status !== 200) return false;
  const read = MEMBERSHIP(
    picked(answer.body, ["state", "role", "organization"]),
    "membership",
  );
  const scopes = answer
    .header("x-oauth-scopes")
    .split(",")
    .map((scope) => scope.trim());
  return (
    read.ok &&
    isName(read.value.organization.login, owner) &&
    scopes.includes("repo")
  );
}

/** Asks, one after the other, for what can show that the credential sees every repository of `owner`. */
async function sightsOf(
  forge: ForgeReader,
  owner: string,
  isOrganization: boolean,
): Promise<readonly Sight[]> {
  const app = await forge.get("/installation/repositories?per_page=1");
  const first = { isFull: isFullInstallation(app, owner), answer: app };
  if (first.isFull || !isOrganization) return [first];
  const member = await forge.get(`/user/memberships/orgs/${owner}`);
  return [
    first,
    { isFull: isOwnerWithFullScope(member, owner), answer: member },
  ];
}

/** The reads among `sights` that failed, which say nothing about the credential. */
function failedReads(sights: readonly Sight[]): string {
  const failed = sights
    .filter(({ answer }) => ![200, 404].includes(statusOf(answer)))
    .map(({ answer }) => told(answer));
  return failed.length === 0
    ? ""
    : ` (a read that could show it failed: ${failed.join("; ")})`;
}

/** Why `remote` is not proven unmanaged; nothing when it is. */
async function remoteProblem(
  { host, owner, name }: Remote,
  forge: ForgeReader,
  shared: ForgeReader,
): Promise<Refusal | undefined> {
  const where = `${host}/${owner}/${name}`;
  const { answer, found } = await repositoryAt(forge, owner, name);
  if (found === undefined)
    return unverified(`${where}: the forge did not show it (${told(answer)})`);
  const registry = await repositoryAt(shared, owner, REGISTRY);
  if (registry.found !== undefined)
    return registryProblem(shared, owner, where, found.id);
  if (statusOf(registry.answer) !== 404)
    return unverified(
      `${where}: its owner's registry could not be read (${told(registry.answer)})`,
    );
  const sights = await sightsOf(shared, owner, found.isOrganization);
  return sights.some(({ isFull }) => isFull)
    ? undefined
    : unverified(
        `${where}: no registry was found, and this credential does not show that it sees every repository of ${owner}${failedReads(sights)}`,
      );
}

/** Proves every remote unmanaged; the first one that cannot be is the refusal. */
export async function unmanagedProblem(
  remotes: readonly Remote[],
  readerFor: (host: string) => ForgeReader | undefined,
): Promise<Refusal | undefined> {
  const scoped = new Map<string, ForgeReader>();
  for (const remote of remotes) {
    const { host, owner } = remote;
    const forge = readerFor(host);
    if (forge === undefined)
      return unverified(
        `${host} is not a forge this harness was installed for`,
      );
    const scope = `${host}/${owner.toLowerCase()}`;
    let shared = scoped.get(scope);
    if (shared === undefined) {
      const reads = new Map<string, Promise<Answer>>();
      shared = {
        get(path) {
          const prior = reads.get(path);
          if (prior !== undefined) return prior;
          const asked = forge.get(path);
          reads.set(path, asked);
          return asked;
        },
      };
      scoped.set(scope, shared);
    }
    const problem = await remoteProblem(remote, forge, shared);
    if (problem !== undefined) return problem;
  }
  return undefined;
}
