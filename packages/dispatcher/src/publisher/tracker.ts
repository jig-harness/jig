// Scope: the issues of one repository as a follow-up uses them: the merge it
// follows, what carries a mark, a new comment or issue, and closing an issue.
import { issueOfBranch } from "@jig/protocol/attempt-branch";
import { githubApi, object } from "./forge.ts";
import { PublicationProblem, Unanswered } from "./problem.ts";

const PAGE = 100;

/** When GitHub last changed what was written, or why it did not write it. */
export type Written =
  | { readonly revision: number }
  | { readonly refused: number };

type Json = ReturnType<typeof object>;

const momentOf = (value: unknown): number => {
  try {
    return Temporal.Instant.from(String(value)).epochMilliseconds;
  } catch {
    throw new Unanswered("GitHub did not say when it was written");
  }
};
const revisionOf = (shown: Json) => momentOf(shown.updated_at);

/** How many commits GitHub counts in a pull request, if it says so. */
export const commitsOf = ({
  commits,
}: Readonly<Record<string, unknown>>): number | undefined =>
  typeof commits === "number" && Number.isSafeInteger(commits) && commits >= 0
    ? commits
    : undefined;

export function githubTracker(api: string, repo: string, token: () => string) {
  const { ask, readable } = githubApi(api, repo, token);

  /** The first entry that carries the mark, from a list that has several
   * pages. `isOver` says that no later entry can. */
  async function marked(
    path: string,
    mark: string,
    isOver: (entry: Json) => boolean = () => false,
  ): Promise<number | undefined> {
    for (let page = 1; ; page += 1) {
      const shown = readable(
        await ask(`${path}&per_page=${PAGE}&page=${page}`),
      );
      if (!Array.isArray(shown)) throw new Unanswered("GitHub sent no list");
      const entries = shown.map(object);
      const found = entries.find(
        ({ body, pull_request: pull }) =>
          !pull && typeof body === "string" && body.includes(mark),
      );
      if (found) return revisionOf(found);
      const last = entries.at(-1);
      if (!last || entries.length < PAGE || isOver(last)) return undefined;
    }
  }

  async function write(
    path: string,
    body: object,
    method: "POST" | "PATCH",
  ): Promise<Written> {
    const answer = await ask(path, body, method);
    const { status } = answer;
    if (status === 200 || status === 201)
      return { revision: revisionOf(object(answer.body)) };
    if (status >= 400 && status < 500 && status !== 408)
      return { refused: status };
    throw new Unanswered(`GitHub answered ${status} to the issue`);
  }

  async function issue(number: string) {
    const shown = object(readable(await ask(`/issues/${number}`)));
    if (String(shown.number) !== number || shown.pull_request)
      throw new PublicationProblem("person", "The issue is not there any more");
    return { isClosed: shown.state === "closed", revision: revisionOf(shown) };
  }

  return {
    /** The merge as GitHub shows it, and the issue it was made for. */
    async merge(prNumber: number, mergeSha: string) {
      const pull = object(readable(await ask(`/pulls/${prNumber}`)));
      const branch = object(pull.head).ref;
      const baseBranch = object(pull.base).ref;
      const number =
        typeof branch === "string" ? issueOfBranch(branch) : undefined;
      if (
        pull.merged !== true ||
        pull.merge_commit_sha !== mergeSha ||
        !number ||
        typeof baseBranch !== "string"
      )
        throw new PublicationProblem(
          "person",
          "GitHub does not show this merge of a pull request that Jig opened",
        );
      return {
        issue: number,
        baseBranch,
        text: typeof pull.body === "string" ? pull.body : "",
        mergedAtMs: momentOf(pull.merged_at),
        commits: commitsOf(pull),
      };
    },

    /** Every path changed by a pull request (including both sides of a
     * rename), or undefined if incomplete. */
    async pullFiles(prNumber: number): Promise<readonly string[] | undefined> {
      const namesOf = (entry: unknown): readonly string[] | undefined => {
        const { filename, previous_filename: previous } = object(entry);
        if (typeof filename !== "string" || !filename) return undefined;
        if (previous === undefined) return [filename];
        return typeof previous === "string" && previous
          ? [filename, previous]
          : undefined;
      };
      const files = new Set<string>();
      for (let page = 1; page <= 30; page += 1) {
        const shown = readable(
          await ask(`/pulls/${prNumber}/files?per_page=${PAGE}&page=${page}`),
        );
        if (!Array.isArray(shown)) return undefined;
        for (const entry of shown) {
          const names = namesOf(entry);
          if (!names) return undefined;
          for (const name of names) files.add(name);
        }
        if (shown.length < PAGE) return [...files];
      }
      // GitHub caps the list at 3,000 files; fail closed when truncated.
      return undefined;
    },

    issue,

    commented: (number: string, mark: string, sinceMs: number) =>
      marked(
        `/issues/${number}/comments?since=${Temporal.Instant.fromEpochMilliseconds(sinceMs)}`,
        mark,
      ),

    /** Issues are listed newest first, so none that is older than the merge is
     * read. */
    filed: (mark: string, sinceMs: number) =>
      marked(
        "/issues?state=all&sort=created&direction=desc",
        mark,
        ({ created_at: at }) => momentOf(at) < sinceMs,
      ),

    comment: (number: string, body: string) =>
      write(`/issues/${number}/comments`, { body }, "POST"),
    file: (title: string, body: string) =>
      write("/issues", { title, body }, "POST"),
    close: (number: string) =>
      write(
        `/issues/${number}`,
        { state: "closed", state_reason: "completed" },
        "PATCH",
      ),
  };
}

export type Tracker = ReturnType<typeof githubTracker>;
