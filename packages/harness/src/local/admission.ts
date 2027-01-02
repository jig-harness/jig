// Scope: proving that a repository is not managed by a hub before anything is
// done to it with a person's own credentials (`OP-ID-11`, for `OP-WORK-09`).
// The registry is found by discovery.ts and then verified exactly as the hub
// verifies it: its branch protection, its whole record history and its signed
// checkpoints. What that shows counts only for an owner of whom the operator
// says where the registry is, or that there is none. Every error and every
// doubt refuses, and so does a namespace default, which this harness does not
// accept as a proof.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  type ConfiguredRegistry,
  createSourceBindings,
  type GitHubApi,
  GitHubRefStore,
  isRefusal,
  type SourceBindings,
} from "@jig/hub/source-bindings";
import { hubOfPull } from "@jig/protocol/hub-mark";
import { Defect } from "../../../../plugin/shared/errors.ts";
import type { Environment } from "../agent-env.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { fields } from "../shape.ts";
import { now } from "../time.ts";
import {
  discoverRegistry,
  readRepository,
  type Repository,
} from "./discovery.ts";
import { GITHUB, type GitHub } from "./github.ts";
import { GIT_OID, type LaunchProof, type PullHead } from "./launch-proof.ts";
import { pullHeadConfigTargets } from "./pull-config.ts";
import { type OperatorStatement, silenceProblem } from "./registries.ts";
import type { Remote } from "./remotes.ts";

/** How long the reads of one repository may take, before its registry's own five seconds. */
const DISCOVERY_MS = 5_000;

const unverified = (where: string, problem: string): Refusal =>
  refuse("authority-unverified", `${where}: ${problem}`);

const managed = (where: string, problem: string): Refusal => ({
  ...unverified(
    where,
    `${problem}, so its work is the dispatcher's and not a local run's`,
  ),
  managedTarget: true,
});

/** What a proof reads with. */
export interface Admission {
  readonly github: GitHub;
  readonly stated: OperatorStatement;
  readonly env?: Environment;
  readonly nowMs?: () => number;
}

/** What the verifiers of one run remember, so a second proof checks that no registry's history was rewritten after the first. */
export type VerifierMemory = Map<string, RegistryVerifier>;

interface RegistryVerifier {
  readonly verifier: SourceBindings;
  readonly calls: AsyncLocalStorage<GitHubApi>;
}

/** The verifiers of the registries met so far, each made once so it reads a history once. */
class Verifiers {
  readonly #made: VerifierMemory;
  readonly #admission: Admission;

  constructor(admission: Admission, made: VerifierMemory) {
    this.#admission = admission;
    this.#made = made;
  }

  recordProblem(
    registry: ConfiguredRegistry,
    repository: Repository,
    where: string,
  ): Promise<Refusal | undefined> {
    const key = `${registry.repositoryId}\n${registry.location.branch}`;
    const held = this.#made.get(key) ?? this.#make(registry);
    this.#made.set(key, held);
    return held.calls.run(this.#admission.github.api, () =>
      recordProblem(held.verifier, repository, where),
    );
  }

  #make(registry: ConfiguredRegistry): RegistryVerifier {
    const calls = new AsyncLocalStorage<GitHubApi>();
    const current = (): GitHubApi => {
      const api = calls.getStore();
      if (api === undefined) throw new Defect("Missing registry read scope");
      return api;
    };
    const nowMs = this.#admission.nowMs ?? now;
    return {
      calls,
      verifier: createSourceBindings({
        store: new GitHubRefStore({
          api: {
            graphql: (request) => current().graphql(request),
            rest: (request) => current().rest(request),
            pages: (request) => current().pages(request),
          },
          registry,
          nowMs,
        }),
        location: registry.location,
        nowMs,
      }),
    };
  }
}

/** Why the registry does not prove `repository` unmanaged; nothing when it does. */
async function recordProblem(
  verifier: SourceBindings,
  repository: Repository,
  where: string,
): Promise<Refusal | undefined> {
  const binding = await verifier.verify({
    kind: "repository",
    forgeId: GITHUB,
    ownerId: String(repository.ownerId),
    repoId: String(repository.id),
  });
  if (isRefusal(binding)) return unverified(where, binding.reason);
  if (binding.mode === "managed")
    return managed(where, "it is managed by a hub");
  return binding.proof === "namespace-never-enrolled"
    ? unverified(
        where,
        "only its owner's default (org-default.json) speaks for it, which a local run does not accept; its owner can write it a record of its own",
      )
    : undefined;
}

/** Why a repository whose owner has no registry is a hub's all the same, or
 * nothing when no open pull request says so. A hub keeps such a binding in its
 * own store, which nobody else can read, so finding no mark proves nothing. */
async function hubProblem(
  { owner, name, id }: Repository,
  where: string,
  github: GitHub,
  deadlineAt: number,
): Promise<Refusal | undefined> {
  const answer = await github.get(
    `repos/${owner}/${name}/pulls?state=open&per_page=100`,
    deadlineAt,
  );
  if (!answer.ok || !Array.isArray(answer.body))
    return unverified(
      where,
      `its open pull requests, which may show a hub at work, could not be read${answer.ok ? "" : ` (${answer.reason})`}`,
    );
  const part = (value: unknown) => {
    const read = fields(value, "answer");
    return read.ok ? read.value : {};
  };
  for (const pull of answer.body) {
    const { body, head } = part(pull);
    const { ref, repo } = part(head);
    const hub = part(repo).id === id ? hubOfPull(ref, body) : undefined;
    if (hub !== undefined)
      return managed(where, `the hub ${hub} opened a pull request in it`);
  }
  return undefined;
}

/** A repository proven unmanaged, with the registry that proved it: a second proof must find the same one. */
export type Proof = Repository & {
  readonly registry: string;
  /** For each pull request of it the run is about, the repository and the commit its head was at. */
  readonly heads?: readonly PullHead[];
  /** Why it is a hub's: only in a proof asked to let such a repository through. */
  readonly managed?: string;
};

/** What a caller does with a repository that is shown to be a hub's: nearly every act refuses it. */
export type ManagedTargets = "refuse" | "report";

/** What must stay the same of a repository while a run goes on. */
export const identityOf = ({
  ownerId,
  owner,
  name,
  registry,
  defaultBranch,
  parent,
}: Proof): string =>
  JSON.stringify({
    ownerId,
    owner: owner.toLowerCase(),
    name: name.toLowerCase(),
    registry: registry.toLowerCase(),
    defaultBranch,
    parent:
      parent === undefined
        ? null
        : {
            owner: parent.owner.toLowerCase(),
            name: parent.name.toLowerCase(),
          },
  });

/** What was proven, for everything the run starts; each call writes a launch of its own. */
export const writtenProof = (proof: readonly Proof[]): string => {
  const written: LaunchProof = {
    launch: randomUUID(),
    repositories: proof.map((repo) => ({
      id: repo.id,
      owner: repo.owner,
      name: repo.name,
      heads: repo.heads ?? [],
      identity: identityOf(repo),
    })),
  };
  return JSON.stringify(written);
};

/** One repository proven unmanaged, with what it was forked from; or the refusal. */
async function proven(
  { owner, name }: Remote,
  where: string,
  { github, stated, nowMs = now }: Admission,
  verifiers: Verifiers,
  managedTargets: ManagedTargets,
): Promise<Outcome<Proof>> {
  const deadlineAt = nowMs() + DISCOVERY_MS;
  const { answer, found } = await readRepository(
    github,
    owner,
    name,
    deadlineAt,
  );
  if (found === undefined)
    return unverified(
      where,
      `GitHub did not show it whole under that name${answer.ok ? "" : ` (${answer.reason})`}`,
    );
  const registry = await discoverRegistry(
    github,
    found,
    stated.registries,
    deadlineAt,
  );
  if (!registry.ok) return unverified(where, registry.reason);
  const problem =
    registry.value === undefined
      ? await hubProblem(found, where, github, deadlineAt)
      : await verifiers.recordProblem(registry.value, found, where);
  const at = registry.value;
  const proof = {
    ...found,
    registry:
      at === undefined
        ? "none"
        : `${at.repositoryId}@${at.location.ownerId}/${at.location.branch}`,
  };
  const isReported =
    problem?.managedTarget === true && managedTargets === "report";
  if (problem !== undefined && !isReported) return problem;
  // A pull request's text is no evidence of a hub, so a repository nobody can
  // tell about is refused whatever its pull requests say.
  const silence = silenceProblem(stated, found, at);
  if (silence !== undefined) return unverified(where, silence);
  return ok(isReported ? { ...proof, managed: problem.reason } : proof);
}

/** A repository to prove, optionally carrying a pull request, issue or head commit whose configuration must also be proven. */
type Target = Remote & { readonly commit?: string };

/** The repository and commit a pull request's head is at, or the refusal when either cannot be established: GitHub answers 404 for what a token cannot read, a deleted fork's head included. */
async function headOf(
  { owner, name, pull }: Remote,
  where: string,
  { github, nowMs = now }: Admission,
): Promise<Outcome<Target>> {
  const answer = await github.get(
    `repos/${owner}/${name}/pulls/${pull}`,
    nowMs() + DISCOVERY_MS,
  );
  const at = (...keys: string[]): unknown =>
    keys.reduce<unknown>(
      (value, key) => {
        const found = fields(value, "answer");
        return found.ok ? found.value[key] : undefined;
      },
      answer.ok ? answer.body : null,
    );
  const headName = at("head", "repo", "name");
  const login = at("head", "repo", "owner", "login");
  if (typeof headName !== "string" || typeof login !== "string")
    return unverified(
      where,
      `the head repository of pull request ${pull} cannot be established${answer.ok ? " (its fork may be deleted)" : ` (${answer.reason})`}, so what it publishes to is unproven`,
    );
  const sha = at("head", "sha");
  return typeof sha === "string" && GIT_OID.test(sha)
    ? ok({ host: GITHUB, owner: login, name: headName, commit: sha })
    : unverified(
        where,
        `the head commit of pull request ${pull} cannot be established, so its configuration is unproven`,
      );
}

/** Why the issue a run is about cannot be read, or nothing when it can. */
async function itemProblem(
  { owner, name, item }: Remote,
  where: string,
  { github, nowMs = now }: Admission,
): Promise<Refusal | undefined> {
  const answer = await github.get(
    `repos/${owner}/${name}/issues/${item}`,
    nowMs() + DISCOVERY_MS,
  );
  return answer.ok
    ? undefined
    : unverified(where, `issue ${item} cannot be read (${answer.reason})`);
}

/** The repositories a proven one leads to: where its pull request's head is, what that head's configuration names, and what a fork was made from. */
async function alsoReached(
  target: Target,
  found: Repository,
  admission: Admission,
): Promise<Outcome<readonly Target[]>> {
  const parent: Target[] =
    found.parent === undefined ? [] : [{ host: GITHUB, ...found.parent }];
  const where = nameOf(target);
  if (target.item !== undefined) {
    const problem = await itemProblem(
      target,
      `${where}#${target.item}`,
      admission,
    );
    if (problem !== undefined) return problem;
  }
  if (target.commit !== undefined) {
    const configured = await pullHeadConfigTargets(
      found,
      target.commit,
      where,
      admission.github,
      (admission.nowMs ?? now)() + DISCOVERY_MS,
      admission.env,
    );
    if (!configured.ok) return configured;
    parent.push(...configured.value);
  }
  if (target.pull === undefined) return ok(parent);
  const head = await headOf(target, `${where}#${target.pull}`, admission);
  return head.ok ? ok([head.value, ...parent]) : head;
}

const nameOf = ({ host, owner, name }: Remote): string =>
  `${host}/${owner}/${name}`;

const targetKey = (target: Target): string =>
  `${nameOf(target)}#${target.pull ?? ""}/${target.item ?? ""}@${target.commit ?? ""}`.toLowerCase();

/** One target proven, with its place in `evidence`; the repositories it leads to, or the refusal. A repository is read once, however many numbers name pull requests of it. */
async function proveOne(
  target: Target,
  admission: Admission,
  verifiers: Verifiers,
  evidence: Map<string, Proof>,
  managedTargets: ManagedTargets,
): Promise<Outcome<readonly Target[]>> {
  const where = nameOf(target);
  const known = evidence.get(where.toLowerCase());
  const read =
    known === undefined
      ? await proven(target, where, admission, verifiers, managedTargets)
      : ok(known);
  if (!read.ok) return read;
  const more = await alsoReached(target, read.value, admission);
  if (!more.ok) return more;
  const [head] = more.value;
  const heads =
    target.pull === undefined || head?.commit === undefined
      ? read.value.heads
      : [
          ...(read.value.heads ?? []),
          {
            pull: target.pull,
            repository: nameOf(head).toLowerCase(),
            commit: head.commit,
          },
        ];
  evidence.set(where.toLowerCase(), {
    ...read.value,
    ...(heads === undefined ? {} : { heads }),
  });
  return more;
}

/**
 * Proves every repository unmanaged, and those that forks among them publish
 * to; the first that cannot be is the refusal. `admit` finds the credential,
 * and is asked only once every target is on the host it belongs to. With
 * `report`, one that is shown to be a hub's is no refusal and its proof says
 * so; the caller then decides what may still be done there.
 */
export async function provenTargets(
  targets: readonly Remote[],
  admit: () => Outcome<Admission>,
  memory: VerifierMemory = new Map(),
  managedTargets: ManagedTargets = "refuse",
): Promise<Outcome<readonly Proof[]>> {
  const foreign = targets.find(({ host }) => host !== GITHUB);
  if (foreign !== undefined)
    return unverified(
      nameOf(foreign),
      `a local run is only admitted on ${GITHUB}, the one host a credential is bound to`,
    );
  const admission = admit();
  if (!admission.ok) return admission;
  const verifiers = new Verifiers(admission.value, memory);
  const left = new Map<string, Target>(
    targets.map((target) => [targetKey(target), target]),
  );
  const evidence = new Map<string, Proof>();
  // A map is walked in the order it was filled, entries added on the way included.
  for (const target of left.values()) {
    const step = await proveOne(
      target,
      admission.value,
      verifiers,
      evidence,
      managedTargets,
    );
    if (!step.ok) return step;
    for (const next of step.value) {
      const key = targetKey(next);
      if (!left.has(key)) left.set(key, next);
    }
  }
  return ok([...evidence.values()]);
}

/** The refusal for the first repository that is not proven unmanaged, or nothing. */
export async function unmanagedProblem(
  targets: readonly Remote[],
  admit: () => Outcome<Admission>,
): Promise<Refusal | undefined> {
  const proof = await provenTargets(targets, admit);
  return proof.ok ? undefined : proof;
}
