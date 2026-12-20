// Scope: proving that a repository is not managed by a hub before anything is
// done to it with a person's own credentials (`OP-ID-11`, for `OP-WORK-09`).
// The registry is found by discovery.ts and then verified exactly as the hub
// verifies it: its branch protection, its whole record history and its signed
// checkpoints. Every error and every doubt refuses, and so does a namespace
// default, which this harness does not accept as a proof.
import {
  type ConfiguredRegistry,
  createSourceBindings,
  GitHubRefStore,
  isRefusal,
  type SourceBindings,
} from "@jig/hub/source-bindings";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { fields, listOf, parseJson, text } from "../shape.ts";
import { now } from "../time.ts";
import {
  discoverRegistry,
  readRepository,
  type Repository,
} from "./discovery.ts";
import { GITHUB, type GitHub } from "./github.ts";
import type { Remote } from "./remotes.ts";

/** How long the reads of one repository may take, before its registry's own five seconds. */
const DISCOVERY_MS = 5_000;

const unverified = (where: string, problem: string): Refusal =>
  refuse("authority-unverified", `${where}: ${problem}`);

/** What a proof reads with. */
export interface Admission {
  readonly github: GitHub;
  readonly registries: readonly ConfiguredRegistry[];
  readonly nowMs?: () => number;
}

/** What the verifiers of one run remember, so a second proof checks that no registry's history was rewritten after the first. */
export type VerifierMemory = Map<string, SourceBindings>;

/** The verifiers of the registries met so far, each made once so it reads a history once. */
class Verifiers {
  readonly #made: VerifierMemory;
  readonly #admission: Admission;

  constructor(admission: Admission, made: VerifierMemory) {
    this.#admission = admission;
    this.#made = made;
  }

  of(registry: ConfiguredRegistry): SourceBindings {
    const key = `${registry.repositoryId}\n${registry.location.branch}`;
    const held = this.#made.get(key);
    if (held !== undefined) return held;
    const nowMs = this.#admission.nowMs ?? now;
    const made = createSourceBindings({
      store: new GitHubRefStore({
        api: this.#admission.github.api,
        registry,
        nowMs,
      }),
      location: registry.location,
      nowMs,
    });
    this.#made.set(key, made);
    return made;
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
    return unverified(
      where,
      "it is managed by a hub, so its work is the dispatcher's and not a local run's",
    );
  return binding.proof === "namespace-never-enrolled"
    ? unverified(
        where,
        "only its owner's default (org-default.json) speaks for it, which a local run does not accept; its owner can write it a record of its own",
      )
    : undefined;
}

/** A repository proven unmanaged, with the registry that proved it: a second proof must find the same one. */
export type Proof = Repository & {
  readonly registry: string;
  /** For each pull request of it the run is about, the repository its head was in. */
  readonly heads?: readonly string[];
};

/** What a local run gives the tool it starts: what was proven of each repository, by its ID. */
export const LAUNCH_PROOF = "JIG_LOCAL_RUN_PROOF";

/** What must stay the same of a repository while a run goes on. */
export const identityOf = ({
  ownerId,
  owner,
  name,
  registry,
  defaultBranch,
  parent,
  heads,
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
    heads: [...(heads ?? [])].sort(),
  });

export const writtenProof = (proof: readonly Proof[]): string =>
  JSON.stringify(proof.map((each) => [String(each.id), identityOf(each)]));

/** The identities a launch wrote, by repository ID; none when no run started this, undefined when they cannot be read. */
export function launchProof(
  written: string | undefined,
): ReadonlyMap<string, string> | undefined {
  if (!written) return new Map();
  const read = parseJson(
    written,
    listOf((value, at) => {
      const pair = listOf(text(/^\P{Cc}{1,512}$/u))(value, at);
      return pair.ok && pair.value.length !== 2 ? { ok: false, at } : pair;
    }),
    LAUNCH_PROOF,
  );
  return read.ok
    ? new Map(read.value.map(([id = "", identity = ""]) => [id, identity]))
    : undefined;
}

/** One repository proven unmanaged, with what it was forked from; or the refusal. */
async function proven(
  { owner, name }: Remote,
  where: string,
  { github, registries, nowMs = now }: Admission,
  verifiers: Verifiers,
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
    registries,
    deadlineAt,
  );
  if (!registry.ok) return unverified(where, registry.reason);
  const problem =
    registry.value === undefined
      ? undefined
      : await recordProblem(verifiers.of(registry.value), found, where);
  const at = registry.value;
  return (
    problem ??
    ok({
      ...found,
      registry:
        at === undefined
          ? "none"
          : `${at.repositoryId}@${at.location.ownerId}/${at.location.branch}`,
    })
  );
}

/** The repository a pull request's head is in, or the refusal when it cannot be established: GitHub answers 404 for what a token cannot read, a deleted fork's head included. */
async function headOf(
  { owner, name, pull }: Remote,
  where: string,
  { github, nowMs = now }: Admission,
): Promise<Outcome<Remote>> {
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
  return typeof headName === "string" && typeof login === "string"
    ? ok({ host: GITHUB, owner: login, name: headName })
    : unverified(
        where,
        `the head repository of pull request ${pull} cannot be established${answer.ok ? " (its fork may be deleted)" : ` (${answer.reason})`}, so what it publishes to is unproven`,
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

/** The repositories a proven one leads to: where its pull request's head is, and what a fork was made from. */
async function alsoReached(
  target: Remote,
  found: Repository,
  admission: Admission,
): Promise<Outcome<readonly Remote[]>> {
  const parent =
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
  if (target.pull === undefined) return ok(parent);
  const head = await headOf(target, `${where}#${target.pull}`, admission);
  return head.ok ? ok([head.value, ...parent]) : head;
}

const nameOf = ({ host, owner, name }: Remote): string =>
  `${host}/${owner}/${name}`;

/** One target proven, with its place in `evidence`; the repositories it leads to, or the refusal. A repository is read once, however many numbers name pull requests of it. */
async function proveOne(
  target: Remote,
  admission: Admission,
  verifiers: Verifiers,
  evidence: Map<string, Proof>,
): Promise<Outcome<readonly Remote[]>> {
  const where = nameOf(target);
  const known = evidence.get(where.toLowerCase());
  const read =
    known === undefined
      ? await proven(target, where, admission, verifiers)
      : ok(known);
  if (!read.ok) return read;
  const more = await alsoReached(target, read.value, admission);
  if (!more.ok) return more;
  const [head] = target.pull === undefined ? [] : more.value;
  const heads =
    head === undefined
      ? read.value.heads
      : [...(read.value.heads ?? []), `${target.pull}>${nameOf(head)}`];
  evidence.set(where.toLowerCase(), {
    ...read.value,
    ...(heads === undefined ? {} : { heads }),
  });
  return more;
}

/**
 * Proves every repository unmanaged, and those that forks among them publish
 * to; the first that cannot be is the refusal. `admit` finds the credential,
 * and is asked only once every target is on the host it belongs to.
 */
export async function provenTargets(
  targets: readonly Remote[],
  admit: () => Outcome<Admission>,
  memory: VerifierMemory = new Map(),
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
  const left = new Map(
    targets.map((target) => [
      `${nameOf(target)}#${target.pull ?? ""}/${target.item ?? ""}`.toLowerCase(),
      target,
    ]),
  );
  const evidence = new Map<string, Proof>();
  // A map is walked in the order it was filled, entries added on the way included.
  for (const target of left.values()) {
    const step = await proveOne(target, admission.value, verifiers, evidence);
    if (!step.ok) return step;
    for (const next of step.value) {
      const key = `${nameOf(next)}#/`.toLowerCase();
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
