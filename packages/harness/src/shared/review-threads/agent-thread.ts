/**
 * When a thread that only the resolving login wrote in may be resolved: every
 * comment in it is an agent's own (`agent-mark.ts`), it opens with a finding,
 * and its last comment answers with a commit and a test that GitHub confirms.
 */
import { fail } from "../../../../../plugin/shared/cli.ts";
import { type AnswerMark, verifiedMark } from "./agent-mark.ts";
import { ghOrExit } from "./gh.ts";
import type { ResolutionComment } from "./resolution-follow-up.ts";

/** The pull request behind a thread, as far as the proof needs it. */
export interface ThreadPull {
  readonly repository: string;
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
 * the pull request, came after the commit the finding was written on, and
 * changed the test. That the test failed first is the answering agent's word,
 * which its marker signs.
 */
export async function proofRefusal(
  label: string,
  pull: ThreadPull,
  proof: Pick<AnswerMark, "commit" | "test">,
): Promise<string | null> {
  const { repository, head, reviewed } = pull;
  const toHead = await comparison(label, repository, proof.commit, head);
  if (toHead !== "ahead" && toHead !== "identical")
    return `commit ${proof.commit} is not on the pull request's head`;
  const since = await comparison(label, repository, reviewed, proof.commit);
  if (since !== "ahead" && since !== "diverged")
    return `commit ${proof.commit} is not newer than the finding`;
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
  const marks = own.map(({ id, body }) => verifiedMark(id, body));
  if (marks.length === 0 || marks.includes(null))
    refuse("a comment in it carries no marker of an agent on this machine");
  if (marks[0]?.kind !== "finding") refuse("it does not open with a finding");
  const answer = marks.at(-1);
  if (answer?.kind !== "answer")
    return refuse("its last comment does not name a fixing commit and a test");
  if (pull === null)
    return refuse("its pull request and reviewed commit cannot be read");
  const why = await proofRefusal("resolve-thread", pull, answer);
  if (why !== null) refuse(why);
}
