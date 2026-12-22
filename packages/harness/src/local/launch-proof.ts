// Scope: what a local run hands to everything it starts: what was proven of
// each repository, and the head commit each named pull request was admitted
// at. Written once by `jig run`, read by the publication guard and by the
// attach of `drive-pr`. It imports only what reads a shape, because the
// skills' scripts read it without the rest of the proof.
import { ok, type Outcome, refuse } from "../refusal.ts";
import { closed, listOf, parseJson, type Read, text, whole } from "../shape.ts";

/** What a local run gives the tool it starts. */
export const LAUNCH_PROOF = "JIG_LOCAL_RUN_PROOF";

/** A full SHA-1 commit ID, as GitHub gives one. */
export const GIT_OID = /^[0-9a-f]{40}$/;

const PULL_HEAD = closed({
  pull: whole(1),
  repository: text(/^github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
  commit: text(GIT_OID),
});
export type PullHead = Read<typeof PULL_HEAD>;

const REPOSITORY = closed({
  id: whole(1),
  owner: text(/^[A-Za-z0-9._-]+$/),
  name: text(/^[A-Za-z0-9._-]+$/),
  identity: text(/^\P{Cc}+$/u),
  heads: listOf(PULL_HEAD),
});

/** What one launch's ID looks like: a random UUID. */
const LAUNCH_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isLaunchId = (value: unknown): value is string =>
  typeof value === "string" && LAUNCH_ID.test(value);

const PROOF = closed({
  /** Tells two runs apart that proved the same thing. */
  launch: text(LAUNCH_ID),
  repositories: listOf(REPOSITORY),
});
export type LaunchProof = Read<typeof PROOF>;

/** The proof `written` holds, or nothing when no local run started this process. */
export function launchProof(
  written: string | undefined,
): Outcome<LaunchProof | undefined> {
  if (written === undefined) return ok(undefined);
  const read = parseJson(written, PROOF, LAUNCH_PROOF);
  return read.ok
    ? ok(read.value)
    : refuse("authority-unverified", `${LAUNCH_PROOF}: cannot be read`);
}

type Env = Readonly<Record<string, string | undefined>>;

/** The proof as a `KEY=value` word, for a command whose shell does not inherit this environment. */
export const launchProofWords = (env: Env): string[] => {
  const written = env[LAUNCH_PROOF];
  return written === undefined ? [] : [`${LAUNCH_PROOF}=${written}`];
};

/** The commit a launch admitted a pull request's head at. */
export interface AdmittedHead {
  readonly launch: string;
  readonly commit: string;
}

/**
 * The head commit pull request `pull` was admitted at, or nothing when no
 * local run started this process or its launch named no such pull request (one
 * the run opened itself). Two repositories' pull requests of one number that
 * were admitted at different commits leave none to hold the worktree to.
 */
export function admittedHead(
  env: Env,
  pull: number,
): Outcome<AdmittedHead | undefined> {
  const proof = launchProof(env[LAUNCH_PROOF]);
  if (!proof.ok) return proof;
  const commits = new Set(
    (proof.value?.repositories ?? []).flatMap(({ heads }) =>
      heads.filter((head) => head.pull === pull).map(({ commit }) => commit),
    ),
  );
  const [commit] = commits;
  if (proof.value === undefined || commit === undefined) return ok(undefined);
  return commits.size === 1
    ? ok({ launch: proof.value.launch, commit })
    : refuse(
        "authority-unverified",
        `the run was admitted at several pull requests numbered ${pull}, so which commit this one was admitted at is unproven`,
      );
}
