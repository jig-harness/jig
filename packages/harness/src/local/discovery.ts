// Scope: where the registry of one owner is (`OP-ID-11`, discovery): the
// operator's own configuration, the forge property an organization sets, and
// the conventional repository. All three are asked, and two that name
// different registries prove nothing. An owner is found to have none only
// when the credential was shown to see every repository of that owner.
import {
  type ConfiguredRegistry,
  isRefusal,
  type RegistryLocation,
  resolveRegistryLocation,
} from "@jig/hub/source-bindings";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { type Fields, fields } from "../shape.ts";
import { type Answer, GITHUB, type GitHub } from "./github.ts";

const CONVENTION = ".jig-hub-authority";
const PROPERTY = "jig_authority_registry";
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

/** A repository as GitHub describes it, by the numbers a rename does not change. */
export interface Repository {
  readonly id: number;
  readonly owner: string;
  readonly ownerId: number;
  readonly name: string;
  readonly isOrganization: boolean;
  readonly defaultBranch: string;
  /** What a fork was made from, where gh opens the fork's pull requests. */
  readonly parent?: { readonly owner: string; readonly name: string };
}

const fieldsOf = (value: unknown): Fields => {
  const read = fields(value, "answer");
  return read.ok ? read.value : {};
};
const isName = (a: unknown, b: string): a is string =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const isId = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

/** The owner an answer describes when it is `login`. */
function ownerIn(
  value: unknown,
  login: string,
): Pick<Repository, "owner" | "ownerId" | "isOrganization"> | undefined {
  const { login: owner, id, type } = fieldsOf(value);
  return isName(owner, login) &&
    isId(id) &&
    (type === "Organization" || type === "User")
    ? { owner, ownerId: id, isOrganization: type === "Organization" }
    : undefined;
}

/** What a fork's answer says it was made from, nothing for a repository of its own, or undefined when it says neither. */
function parentIn({
  fork,
  parent,
}: Fields): Pick<Repository, "parent"> | undefined {
  if (fork === false) return {};
  const { name, owner } = fieldsOf(parent);
  const { login } = fieldsOf(owner);
  return typeof name === "string" && typeof login === "string"
    ? { parent: { owner: login, name } }
    : undefined;
}

/** The repository an answer describes when it is exactly `owner/name`. */
function repositoryIn(
  body: unknown,
  owner: string,
  name: string,
): Repository | undefined {
  const found = fieldsOf(body);
  const holder = ownerIn(found.owner, owner);
  const madeFrom = parentIn(found);
  return holder !== undefined &&
    madeFrom !== undefined &&
    isName(found.name, name) &&
    isId(found.id) &&
    typeof found.default_branch === "string"
    ? {
        ...holder,
        id: found.id,
        name: found.name,
        defaultBranch: found.default_branch,
        ...madeFrom,
      }
    : undefined;
}

const told = (answer: Answer): string =>
  answer.ok ? "the answer is about something else" : answer.reason;

/** `owner/name` as GitHub shows it; a redirect from an old name is no answer. */
export async function readRepository(
  github: GitHub,
  owner: string,
  name: string,
  deadlineAt: number,
): Promise<{ readonly answer: Answer; readonly found?: Repository }> {
  const answer = await github.get(`repos/${owner}/${name}`, deadlineAt);
  const found = answer.ok ? repositoryIn(answer.body, owner, name) : undefined;
  return found === undefined ? { answer } : { answer, found };
}

/** The repository of `owner` a property's value names, as its name alone or behind the owner's. */
function ownRepository(value: unknown, owner: string): string | undefined {
  const parts = typeof value === "string" ? value.split("/") : [];
  const name = parts.pop() ?? "";
  const isOwn =
    parts.length === 0 || (parts.length === 1 && isName(parts[0], owner));
  return isOwn && NAME.test(name) ? name : undefined;
}

/** Why the property's value may be set by someone other than the organization's owners, or nothing when only they set it. */
async function ownersOnly(
  github: GitHub,
  owner: string,
  deadlineAt: number,
): Promise<string | undefined> {
  const answer = await github.get(
    `orgs/${owner}/properties/schema/${PROPERTY}`,
    deadlineAt,
  );
  if (!answer.ok)
    return `who may set the ${PROPERTY} property could not be read (${told(answer)})`;
  return fieldsOf(answer.body).values_editable_by === "org_actors"
    ? undefined
    : `the ${PROPERTY} property of ${owner} can be set by a repository's own administrators, so its value is no authority`;
}

/** The one row of a property list that declares the registry, nothing when none does, or what is wrong with the list. */
function declarationIn(rows: readonly unknown[]): Fields | undefined | string {
  const read = rows.map((row) => fields(row, "property"));
  if (read.some((row) => !row.ok)) return "are not in a form that can be read";
  const declared = read.flatMap((row) =>
    row.ok && isName(row.value.property_name, PROPERTY) ? [row.value] : [],
  );
  return declared.length > 1
    ? `declare ${PROPERTY} more than once`
    : declared[0];
}

/** The registry an organization's property names for `repository`, or undefined when it sets none. */
async function propertyOf(
  github: GitHub,
  { owner, name, isOrganization }: Repository,
  deadlineAt: number,
): Promise<Outcome<string | undefined>> {
  // Only an organization has properties.
  if (!isOrganization) return ok(undefined);
  const answer = await github.get(
    `repos/${owner}/${name}/properties/values`,
    deadlineAt,
  );
  if (!answer.ok || !Array.isArray(answer.body))
    return unverified(
      `the properties of ${owner}/${name}, which may name its registry, could not be read (${told(answer)})`,
    );
  const declared = declarationIn(answer.body);
  if (typeof declared === "string")
    return unverified(`the properties of ${owner}/${name} ${declared}`);
  const set = declared;
  if (set === undefined || set.value === null) return ok(undefined);
  const editable = await ownersOnly(github, owner, deadlineAt);
  if (editable !== undefined) return unverified(editable);
  const registry = ownRepository(set.value, owner);
  return registry === undefined
    ? unverified(
        `the ${PROPERTY} property of ${owner}/${name} names no repository of ${owner}`,
      )
    : ok(registry);
}

/** Why an App installation may not see every repository of the owner, or nothing when it does. */
async function installationProblem(
  github: GitHub,
  ownerId: number,
  deadlineAt: number,
): Promise<string | undefined> {
  const answer = await github.get(
    "installation/repositories?per_page=1",
    deadlineAt,
  );
  if (!answer.ok) return told(answer);
  const { repository_selection: selection, repositories } = fieldsOf(
    answer.body,
  );
  const [first] = Array.isArray(repositories) ? repositories : [];
  return selection === "all" && fieldsOf(fieldsOf(first).owner).id === ownerId
    ? undefined
    : "the App is not installed on all of its repositories";
}

/** Why a person may not see every repository of the owner, or nothing when they do: only an organization's owner does, with a token whose scopes say so. */
async function personProblem(
  github: GitHub,
  { owner, ownerId, isOrganization }: Repository,
  deadlineAt: number,
): Promise<string | undefined> {
  if (!isOrganization)
    return "only an App installed on all of a user's repositories shows that";
  const answer = await github.get(`user/memberships/orgs/${owner}`, deadlineAt);
  if (!answer.ok) return told(answer);
  const { state, role, organization } = fieldsOf(answer.body);
  const isOwner =
    state === "active" &&
    role === "admin" &&
    fieldsOf(organization).id === ownerId;
  const scopes = answer.headers.get("x-oauth-scopes")?.split(/,\s*/) ?? [];
  return isOwner && scopes.includes("repo")
    ? undefined
    : "it is not an organization owner's token with the repo scope";
}

type Provenance = RegistryLocation["provenance"];

const registryAt = (
  registry: Repository,
  provenance: Provenance,
): ConfiguredRegistry => ({
  location: {
    forgeId: GITHUB,
    owner: registry.owner,
    ownerId: String(registry.ownerId),
    repository: registry.name,
    branch: registry.defaultBranch,
    trackerInstanceIds: [],
    provenance,
  },
  repositoryId: String(registry.id),
  rulesetAttestations: [],
});

const isSamePlace = (a: ConfiguredRegistry, b: ConfiguredRegistry): boolean =>
  a.repositoryId === b.repositoryId && a.location.branch === b.location.branch;

/** The one registry `named` agrees on, the strongest source first. */
function agreed(
  named: readonly ConfiguredRegistry[],
): Outcome<ConfiguredRegistry | undefined> {
  const [best, ...others] = named;
  if (best === undefined) return ok(undefined);
  // Another name for the same place is no other registry.
  const rivals = others.filter((other) => !isSamePlace(best, other));
  const resolved = resolveRegistryLocation({
    candidates: [best, ...rivals].map(({ location }) => location),
  });
  return isRefusal(resolved) ? unverified(resolved.reason) : ok(best);
}

/** The repository of the owner at `name`, undefined when GitHub shows none, or a refusal when it did not say. */
async function registryNamed(
  github: GitHub,
  owner: string,
  name: string,
  deadlineAt: number,
): Promise<Outcome<Repository | undefined>> {
  const { answer, found } = await readRepository(
    github,
    owner,
    name,
    deadlineAt,
  );
  return found !== undefined || (!answer.ok && answer.isMissing)
    ? ok(found)
    : unverified(
        `the registry ${owner}/${name} could not be read (${told(answer)})`,
      );
}

/** Why the credential may not see every repository of the owner, or nothing when it does. */
const blindness = (
  github: GitHub,
  repository: Repository,
  deadlineAt: number,
): Promise<string | undefined> =>
  github.isInstallation
    ? installationProblem(github, repository.ownerId, deadlineAt)
    : personProblem(github, repository, deadlineAt);

/** The registry that holds `repository`, or undefined when its owner was shown to have none. */
export async function discoverRegistry(
  github: GitHub,
  repository: Repository,
  configured: readonly ConfiguredRegistry[],
  deadlineAt: number,
): Promise<Outcome<ConfiguredRegistry | undefined>> {
  const { owner, ownerId } = repository;
  const named = configured.filter(
    ({ location }) => location.ownerId === String(ownerId),
  );
  if (
    configured.some(
      (registry) =>
        !named.includes(registry) && isName(registry.location.owner, owner),
    )
  )
    return unverified(
      `the registry configuration gives ${owner} another ownerId than GitHub's, ${ownerId}`,
    );
  const property = await propertyOf(github, repository, deadlineAt);
  if (!property.ok) return property;
  if (property.value !== undefined) {
    const at = await registryNamed(github, owner, property.value, deadlineAt);
    if (!at.ok) return at;
    if (at.value === undefined)
      return unverified(
        `the registry ${owner}/${property.value}, which the ${PROPERTY} property names, is not shown to this credential`,
      );
    named.push(registryAt(at.value, "forge-property"));
  }
  const convention = await registryNamed(github, owner, CONVENTION, deadlineAt);
  if (!convention.ok) return convention;
  if (convention.value !== undefined)
    named.push(registryAt(convention.value, "forge-convention"));
  const registry = agreed(named);
  if (!registry.ok) return registry;
  // A conventional registry that is not shown may still be there, whichever other registry was found.
  if (registry.value !== undefined && convention.value !== undefined)
    return registry;
  const blind = await blindness(github, repository, deadlineAt);
  return blind === undefined
    ? registry
    : unverified(
        `${registry.value === undefined ? "no registry was found" : `the conventional registry ${owner}/${CONVENTION} is not shown`}, and this credential does not show that it sees every repository of ${owner} (${blind})`,
      );
}
