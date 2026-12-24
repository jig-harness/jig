/**
 * When a thread that only the resolving login wrote in may be resolved: every
 * comment in it is an agent's own (`agent-receipts.ts`), it opens with a finding,
 * and its last comment answers with a commit and a test that GitHub confirms.
 */
import { fail } from "../../../../../plugin/shared/cli.ts";
import { agentComment, type FixProof } from "./agent-receipts.ts";
import { ghOrExit } from "./gh.ts";
import type { ResolutionComment } from "./resolution-follow-up.ts";

/** The pull request behind a thread, as far as the proof needs it. */
export interface ThreadPull {
  readonly repository: string;
  /** The repository's address, on whichever GitHub host holds it. */
  readonly address: string;
  readonly head: string;
  /** The commit the finding was written on. */
  readonly reviewed: string;
}

const line = async (label: string, path: string, filter: string) =>
  (await ghOrExit(label, ["api", path, "-q", filter])).trim();

const comparison = (label: string, repo: string, from: string, to: string) =>
  line(label, `repos/${repo}/compare/${from}...${to}?per_page=1`, ".status");

/**
 * Why the fix does not prove the answer, or null when it does: the commit is on
 * the pull request, descends from the commit the finding was written on, and
 * changed the test. Only descent shows that the fix came after the finding: a
 * parallel commit may be older, so history rewritten since the finding leaves
 * the thread to a person. That the test failed first is the answering agent's
 * word.
 */
export async function proofRefusal(
  label: string,
  pull: ThreadPull,
  proof: FixProof,
): Promise<string | null> {
  const { repository, head, reviewed } = pull;
  const toHead = await comparison(label, repository, proof.commit, head);
  if (toHead !== "ahead" && toHead !== "identical")
    return `commit ${proof.commit} is not on the pull request's head`;
  const since = await comparison(label, repository, reviewed, proof.commit);
  if (since !== "ahead")
    return `commit ${proof.commit} does not descend from the commit the finding was written on`;
  const changed = await ghOrExit(label, [
    "api",
    "--paginate",
    `repos/${repository}/commits/${proof.commit}`,
    "-q",
    '.files[] | select(.status != "removed") | .filename',
  ]);
  return changed.split("\n").includes(proof.test)
    ? null
    : `commit ${proof.commit} does not change the test ${proof.test}`;
}

const refuse = (why: string): never =>
  fail(
    6,
    `resolve-thread: REPLY_REQUIRED — only the resolving login wrote in this thread, and ${why}`,
    "A person resolves it, unless an agent opened it with open-thread and answered it with",
    "reply-to-thread --fix-commit <sha> --failing-test <path> on this machine.",
  );

export async function assertAgentThread(
  viewer: string,
  comments: readonly ResolutionComment[],
  pull: ThreadPull | null,
): Promise<void> {
  const own = comments.filter(
    ({ author }) => author.toLowerCase() === viewer.toLowerCase(),
  );
  const posted = own.map(({ id, body }) => agentComment(id, body));
  if (posted.length === 0 || posted.includes(null))
    refuse(
      "no agent on this machine posted every comment in it as it stands now",
    );
  if (posted[0]?.kind !== "finding") refuse("it does not open with a finding");
  const answer = posted.at(-1);
  if (answer?.kind !== "answer")
    return refuse("its last comment does not name a fixing commit and a test");
  if (pull === null)
    return refuse("its pull request and reviewed commit cannot be read");
  const why = await proofRefusal("resolve-thread", pull, answer);
  if (why !== null) refuse(why);
}
