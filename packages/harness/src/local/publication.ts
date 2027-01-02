// Scope: the last word before anything a moved script does is published
// (`OP-ID-11`): the repositories the act names, or that GitHub says its nodes
// are in, and those of the checkout it runs in are proven unmanaged again on
// fresh reads, every time. Where a run was started by `jig run`, each must
// still be the repository that was proven then. A push and a write to a pull
// request touch the repository alone, so a configured tracker that nothing can
// prove yet refuses only what may write to a tracker. Whatever cannot be read,
// looked up or proven refuses as `authority-unverified`, and nothing is sent.
// One act goes ahead in a repository that a hub manages: the filing of one
// issue (`filing.ts`).
import { resolve } from "node:path";
import { failed } from "../../../../plugin/shared/outcome.ts";
import {
  AUTHORITY_UNVERIFIED,
  type Publication,
  type PublicationGuard,
} from "../../../../plugin/shared/outbound/publication.ts";
import {
  type Environment,
  MANAGED_MARK,
  personEnv,
  redirectingName,
} from "../agent-env.ts";
import { type Installed, type Place, readInstalled } from "../installed.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { now } from "../time.ts";
import {
  type Admission,
  identityOf,
  type Proof,
  type ManagedTargets,
  provenTargets,
  type VerifierMemory,
} from "./admission.ts";
import {
  type Filing,
  type FilingStep,
  filingStep,
} from "../shared/tracker/filing.ts";
import { type FilingPlace, filingProblem } from "./filing.ts";
import { GITHUB, GITHUB_API } from "./github.ts";
import { LAUNCH_PROOF, launchProof, type LaunchProof } from "./launch-proof.ts";
import type { Writes } from "./configured.ts";
import { pushRemotes, type Remote } from "./remotes.ts";
import { checkoutTargets, type RunTargets } from "./run-targets.ts";

/** How long looking up the repositories of what an act names may take. */
const LOOKUP_MS = 5_000;

const unverified = (problem: string): Refusal =>
  refuse(AUTHORITY_UNVERIFIED, problem);

/** The variables a moved script's own caller sets to say which tree and pull request a drive works on; what they name is proven, not refused. */
const DRIVES = ["DRIVE_PR_WORKTREE", "DRIVE_PR_TARGET"];
/** The repository a script names for one gh run, or the caller for every one, which is proven as the act's own. */
const NAMES_REPOSITORY = "GH_REPO";
const PUBLIC: Environment = {
  GH_HOST: GITHUB,
  JIG_GITHUB_API_URL: GITHUB_API,
  JIG_GITHUB_GRAPHQL_URL: `${GITHUB_API}/graphql`,
};

/** A repository an act names, as `owner/name` or `host/owner/name`. */
function remoteIn(named: string): Outcome<Remote> {
  const parts = named
    .replace(/^https?:\/\//i, "")
    .replace(/\.git$/i, "")
    .split("/");
  const [name = "", owner = "", host = GITHUB] = parts.reverse();
  return parts.length > 3 ||
    parts.length < 2 ||
    ![owner, name].every(
      (part) => /^[A-Za-z0-9._-]+$/.test(part) && !/^\.+$/.test(part),
    )
    ? unverified("it names a repository this harness cannot read the name of")
    : ok({ host: host.toLowerCase(), owner, name });
}

/** Each of `items` through `read`, or the first refusal. */
function each<T, R>(
  items: readonly T[],
  read: (item: T) => Outcome<R>,
): Outcome<readonly R[]> {
  const found: R[] = [];
  for (const item of items) {
    const one = read(item);
    if (!one.ok) return one;
    found.push(one.value);
  }
  return ok(found);
}

/** The acts without a node that write to a repository or its pull requests. Any other may write to a tracker. A rerun repeats what a push started; any other start of a workflow is not among them. */
const REPOSITORY_ACTS = /^(?:git push$|gh (?:api|pr) |gh run rerun$|GitHub )/;

/** What the act names, and how far it writes. */
interface NamedByAct {
  readonly repositories: readonly Remote[];
  readonly writes: Writes;
}

/** Why the variables of the act's environment could send it somewhere else, or nothing. */
function redirectionProblem(env: Environment): Refusal | undefined {
  const others = Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) =>
        ![...DRIVES, NAMES_REPOSITORY].includes(name) &&
        (value === undefined || PUBLIC[name] !== value),
    ),
  );
  const name = redirectingName(others);
  return name === undefined
    ? undefined
    : unverified(
        `${name} is set, which sends the work somewhere else than this checkout says`,
      );
}

/** What the guard needs of the process it runs in; a test gives its own. */
export interface GuardPlace {
  readonly place: Place;
  readonly env: Environment;
  readonly installed: () => Outcome<Installed>;
  readonly admission: (
    installed: Installed,
    cwd: string,
    env: Environment,
    signal: AbortSignal,
  ) => Outcome<Admission>;
}

/** What a managed repository means for an act: nearly always a refusal; a filing is judged by what it holds. */
const managedTargetsFor = (step: FilingStep | undefined): ManagedTargets =>
  step === undefined ? "refuse" : "report";

/** Proves every act again and remembers what each repository was when it was first proven. */
class Publisher {
  readonly #at: GuardPlace;
  readonly #memory: VerifierMemory = new Map();
  readonly #launch: Outcome<LaunchProof | undefined>;
  readonly #known = new Map<number, string>();
  readonly #idsBySlug = new Map<string, number>();
  readonly #launched: LaunchProof["repositories"];
  readonly #launchPulls: readonly Remote[];

  #installed: Outcome<Installed> | undefined;
  /** The one filing of this process that a managed repository took. */
  #filing: Filing | undefined;

  constructor(at: GuardPlace) {
    this.#at = at;
    this.#launch = launchProof(at.env[LAUNCH_PROOF]);
    this.#launched = this.#launch.ok
      ? (this.#launch.value?.repositories ?? [])
      : [];
    this.#launchPulls = this.#launched.flatMap(({ owner, name, heads }) =>
      heads.map(({ pull }) => ({ host: GITHUB, owner, name, pull })),
    );
    for (const repo of this.#launched) {
      this.#known.set(repo.id, repo.identity);
      this.#idsBySlug.set(slug(repo), repo.id);
    }
  }

  /** Why the act may not be published, or nothing when it may. */
  async problem(act: Publication): Promise<Refusal | undefined> {
    if (this.#at.env[MANAGED_MARK] !== undefined)
      return refuse(
        "effect-forbidden",
        "a managed worker proposes and publishes nothing",
      );
    if (act.signal?.aborted) return unverified("publication was cancelled");
    if (!this.#launch.ok) return this.#launch;
    if (act.unreadable !== undefined) return unverified(act.unreadable);
    if (act.system === "linear" || act.system === "jira")
      return unverified(
        `nothing ties a ${act.system === "jira" ? "Jira" : "Linear"} namespace to a registry yet, so it cannot be proven unmanaged`,
      );
    if (act.system === "notion" || act.system === "store")
      return unverified(
        "no authority binds the reflection store to this repository",
      );
    if (act.changesBoard === true)
      return unverified("nothing can prove a board unmanaged yet");
    this.#installed ??= this.#at.installed();
    if (!this.#installed.ok) return this.#installed;
    return this.#proven(act, this.#installed.value);
  }

  async #proven(
    act: Publication,
    installed: Installed,
  ): Promise<Refusal | undefined> {
    const env = personEnv(act.env ?? this.#at.env);
    const redirected = redirectionProblem(env);
    if (redirected !== undefined) return redirected;
    const cwd = resolve(this.#at.place.caller.cwd, act.cwd ?? ".");
    const signal = act.signal ?? AbortSignal.timeout(30_000);
    const admission = this.#at.admission(installed, cwd, env, signal);
    if (!admission.ok) return admission;
    // gh writes there when the act itself names no repository.
    const inherited = env[NAMES_REPOSITORY];
    const named = await this.#namedBy(
      inherited === undefined || inherited === ""
        ? act
        : { ...act, repositories: [...act.repositories, inherited] },
      admission.value,
    );
    if (!named.ok) return named;
    const seen = () =>
      targetsOf(act, named.value, installed.record.programs.git, cwd, env);
    const before = seen();
    if (!before.ok) return before;
    const step = filingStep(act.mutation);
    const proof = await provenTargets(
      [...before.value.targets, ...this.#launchPulls],
      () => admission,
      this.#memory,
      managedTargetsFor(step),
    );
    if (signal.aborted) return unverified("publication was cancelled");
    if (!proof.ok) return proof;
    const after = seen();
    if (!after.ok) return after;
    if (!Bun.deepEquals(after.value, before.value))
      return unverified(
        "what this writes to changed while it was being proven",
      );
    return (
      this.#changed(proof.value) ??
      (await this.#filed(
        step,
        {
          repositories: named.value.repositories,
          proofs: proof.value,
          github: admission.value.github,
          cwd,
          env,
        },
        signal,
      ))
    );
  }

  /** Why the step of a filing may not be sent to the proven repositories, or nothing. One that may is used up. */
  async #filed(
    step: FilingStep | undefined,
    place: FilingPlace,
    signal: AbortSignal,
  ): Promise<Refusal | undefined> {
    if (step === undefined) return undefined;
    const isManaged = place.proofs.some(({ managed }) => managed !== undefined);
    const problem = isManaged ? await filingProblem(step, place) : undefined;
    if (signal.aborted) return unverified("publication was cancelled");
    if (problem !== undefined) return problem;
    // Nothing waits from here on, so of two calls at once only one goes ahead.
    const { filing } = step;
    if (isManaged && (this.#filing ?? filing) !== filing) {
      filing.refusal =
        "this process has filed an issue already, and a hub manages the repository; file each further issue with a command of its own";
      return refuse("effect-forbidden", filing.refusal);
    }
    if (!step.take()) return unverified("the filing has sent this already");
    if (isManaged) this.#filing = filing;
    return undefined;
  }

  /** The repositories the act names, and those its nodes are in. A REST call names its repository, and no board can be reached through one. */
  async #namedBy(
    act: Publication,
    { github }: Admission,
  ): Promise<Outcome<NamedByAct>> {
    const named = each(act.repositories, remoteIn);
    if (!named.ok) return named;
    if (act.nodes.length === 0)
      return ok({
        repositories: named.value,
        writes:
          REPOSITORY_ACTS.test(act.act) && act.reachesTracker !== true
            ? "repository"
            : "any",
      });
    const homes = await github.homesOf(act.nodes, now() + LOOKUP_MS);
    if (!homes.ok) return unverified(homes.reason);
    const { repositories, arePull } = homes.value;
    if (repositories.length === 0 && named.value.length === 0)
      return unverified("it names nothing that is in a repository");
    const found = each(repositories, remoteIn);
    return found.ok
      ? ok({
          repositories: [...named.value, ...found.value],
          writes: arePull ? "repository" : "any",
        })
      : found;
  }

  /** Compares fresh evidence with the launch and earlier writes. A local run writes only where its launch proof, which every child inherits, says; otherwise a newly proven repository is remembered. */
  // A head's commit is not compared: the drive's own pushes move it, and the attach held the drive's worktree to the admitted one.
  #changed(proofs: readonly Proof[]): Refusal | undefined {
    if (!this.#launch.ok) return this.#launch;
    const fromLaunch = this.#at.env[LAUNCH_PROOF] !== undefined;
    const byId = new Map(proofs.map((proof) => [proof.id, proof]));
    for (const { id, owner, name, heads } of this.#launched) {
      const fresh = byId.get(id)?.heads ?? [];
      if (
        heads.some(
          ({ pull, repository }) =>
            !fresh.some(
              (head) => head.pull === pull && head.repository === repository,
            ),
        )
      )
        return unverified(
          `${owner}/${name}: a pull request head changed since launch; start the run again`,
        );
    }
    for (const proof of proofs) {
      const expectedId = this.#idsBySlug.get(slug(proof));
      const expected = this.#known.get(proof.id);
      if (
        (expectedId !== undefined && expectedId !== proof.id) ||
        (expected !== undefined && expected !== identityOf(proof))
      )
        return unverified(
          `${proof.owner}/${proof.name} is not what it was when first proven; start the run again`,
        );
      if (fromLaunch && expected === undefined)
        return unverified(
          `${proof.owner}/${proof.name} was not proven at launch; name the destination when starting the local run`,
        );
    }
    for (const proof of proofs) {
      this.#known.set(proof.id, identityOf(proof));
      this.#idsBySlug.set(slug(proof), proof.id);
    }
    return undefined;
  }
}

const slug = ({ owner, name }: Pick<Proof, "owner" | "name">): string =>
  `${owner}/${name}`.toLowerCase();

/** Everything the act writes to, with the checkout it runs in and a drive's own tree. */
function targetsOf(
  act: Publication,
  { repositories: named, writes }: NamedByAct,
  git: string,
  cwd: string,
  env: Record<string, string>,
): Outcome<RunTargets> {
  const places = [cwd, env.DRIVE_PR_WORKTREE].filter(
    (at) => at !== undefined && at !== "",
  );
  const found = each([...new Set(places)] as string[], (at) =>
    checkoutTargets(
      { git, cwd: at, env },
      () => {
        if (act.destination === undefined || at !== cwd)
          return ok({ args: [], targets: named });
        const pushed = pushRemotes({ program: git, env }, cwd, act.destination);
        return pushed.ok
          ? ok({ args: [], targets: [...named, ...pushed.value] })
          : pushed;
      },
      undefined,
      writes,
    ),
  );
  return found.ok
    ? ok({ args: [], targets: found.value.flatMap(({ targets }) => targets) })
    : found;
}

/** A guard that proves every publication again, for `guardPublications`. It says each refusal once on standard error. */
export function unmanagedGuard(
  at: GuardPlace,
  say: (line: string) => void,
): PublicationGuard {
  const publisher = new Publisher(at);
  return async (act) => {
    const problem = await publisher.problem(act);
    if (problem === undefined) return null;
    const reason = `${problem.code}: ${act.act} was not sent: ${problem.reason}`;
    say(`jig: ${reason}\n`);
    return {
      ...failed(AUTHORITY_UNVERIFIED, reason).failure,
      ...(problem.managedTarget === true ? { managedTarget: true } : {}),
    };
  };
}

/** The guard of this process, with the installed set and the person's own credential. */
export function installedGuard(
  place: Place,
  admission: (
    installed: Installed,
    place: Place,
    env: Environment,
    signal: AbortSignal,
  ) => Outcome<Admission>,
): PublicationGuard {
  return unmanagedGuard(
    {
      place,
      env: process.env,
      installed: () => readInstalled(place),
      admission: (installed, cwd, env, signal) =>
        admission(
          installed,
          { ...place, caller: { ...place.caller, cwd } },
          env,
          signal,
        ),
    },
    (line) => process.stderr.write(line),
  );
}
