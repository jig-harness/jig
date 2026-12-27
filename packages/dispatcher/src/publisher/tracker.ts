// Scope: the issues of one repository as a follow-up uses them: the merge it
// follows, what carries a mark, a new comment or issue, and closing an issue.
import { issueOfBranch } from "@jig/protocol/attempt-branch";
import { githubApi, object } from "./forge.ts";
import { issueAuthors } from "./issue-authors.ts";
import { person, StateStays, Unanswered } from "./problem.ts";

const PAGE = 100;
const PARK_MS = 20_000;

/** A tracker record found or written at the destination. */
export interface ObservedWrite {
  readonly revision: number;
  readonly url?: string;
  /** What a Linear follow-up issue says. A merge has one, so the issue found
   * for a filing can hold other work than the filing asked for. */
  readonly filed?: { readonly title: string; readonly body: string };
}

export type Written = ObservedWrite | { readonly refused: number };

type Json = ReturnType<typeof object>;

const momentOf = (value: unknown): number => {
  try {
    return Temporal.Instant.from(String(value)).epochMilliseconds;
  } catch {
    throw new Unanswered("GitHub did not say when it was written");
  }
};
const observed = (shown: Json): ObservedWrite => ({
  revision: momentOf(shown.updated_at),
  ...(typeof shown.html_url === "string" ? { url: shown.html_url } : {}),
});

/** What a finished issue's state is called here. */
const CLOSED = "closed";

/** GitHub compares label names in any case. */
const isSame = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const labelsOf = ({ labels }: Json): string[] =>
  Array.isArray(labels)
    ? labels.flatMap((label) => {
        const name = typeof label === "string" ? label : object(label).name;
        return typeof name === "string" ? [name] : [];
      })
    : [];

/** Whether a tracker showed an issue's description: text, or null when it is
 * empty. An omitted field or a value of another shape was not shown. */
export const descriptionShown = (value: unknown): boolean =>
  value === null || typeof value === "string";

/** Whether the issue's labels were not all readable: a label list that is
 * missing or holds a label without a name is not an empty one. */
const labelsIncomplete = ({ labels }: Json): boolean =>
  !Array.isArray(labels) ||
  labels.some(
    (label) =>
      typeof (typeof label === "string" ? label : object(label).name) !==
      "string",
  );

/** The old state labels that still need to be removed. */
export function remainingStateLabels(
  labels: readonly string[],
  target: string | null,
  replaces: readonly string[],
): string[] {
  return labels.filter(
    (label) =>
      (target === null || !isSame(label, target)) &&
      replaces.some((name) => isSame(name, label)),
  );
}

/** How many commits GitHub counts in a pull request, if it says so. */
const commitsOf = ({
  commits,
}: Readonly<Record<string, unknown>>): number | undefined =>
  typeof commits === "number" && Number.isSafeInteger(commits) && commits >= 0
    ? commits
    : undefined;

/** Reads the merge from the forge and maps its branch back to a tracker item. */
export function githubMergeReader(
  { ask, readable }: ReturnType<typeof githubApi>,
  issueFor: (branch: string | undefined) => string | undefined,
  missing: "merge-not-found" | "linear-merge-not-found",
) {
  return async (prNumber: number, mergeSha: string) => {
    const pull = object(readable(await ask(`/pulls/${prNumber}`)));
    const branch = object(pull.head).ref;
    const baseBranch = object(pull.base).ref;
    const issue = issueFor(typeof branch === "string" ? branch : undefined);
    if (
      !issue ||
      pull.merged !== true ||
      pull.merge_commit_sha !== mergeSha ||
      typeof baseBranch !== "string"
    )
      throw person(missing);
    return {
      issue,
      baseBranch,
      text: typeof pull.body === "string" ? pull.body : "",
      mergedAtMs: momentOf(pull.merged_at),
      commits: commitsOf(pull),
    };
  };
}

/** `takenFor` is the issue of a pull request that an owner handed over, or that
 * pull request itself when it has none. No branch of it names one. */
export function githubTracker(
  api: string,
  repo: string,
  token: () => string,
  takenFor?: string,
) {
  const forge = githubApi(api, repo, token);
  const { ask, readable } = forge;
  const ownIssues = issueAuthors(api, token);

  /** The first of these issues that this account wrote. */
  async function firstOwn(shown: readonly Json[]): Promise<Json | undefined> {
    const own = await ownIssues(shown.map(({ node_id: id }) => String(id)));
    return shown.find(({ node_id: id }) => own.has(String(id)));
  }

  /** The first entry that carries the mark and that `pick` takes, from a list
   * that has several pages. `isOver` says that no later entry can. */
  async function marked(
    path: string,
    mark: string,
    isOver: (entry: Json) => boolean = () => false,
    pick: (carrying: readonly Json[]) => Promise<Json | undefined> = async ([
      first,
    ]) => first,
  ): Promise<ObservedWrite | undefined> {
    for (let page = 1; ; page += 1) {
      const shown = readable(
        await ask(`${path}&per_page=${PAGE}&page=${page}`),
      );
      if (!Array.isArray(shown)) throw new Unanswered("GitHub sent no list");
      const entries = shown.map(object);
      const found = await pick(
        entries.filter(
          ({ body, pull_request: pull }) =>
            !pull && typeof body === "string" && body.includes(mark),
        ),
      );
      if (found) return observed(found);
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
    if (status === 200 || status === 201) return observed(object(answer.body));
    if (status >= 400 && status < 500 && status !== 408)
      return { refused: status };
    throw new Unanswered(`GitHub answered ${status} to the issue`);
  }

  async function issue(
    number: string,
    targetState?: string,
    signal?: AbortSignal,
  ) {
    const shown = object(
      readable(await ask(`/issues/${number}`, undefined, "GET", signal)),
    );
    if (
      String(shown.number) !== number ||
      (shown.pull_request && number !== takenFor)
    )
      throw person("issue-missing");
    const labels = labelsOf(shown);
    const isClosed = shown.state === "closed";
    return {
      ...observed(shown),
      isClosed,
      labels,
      ...(labelsIncomplete(shown) ? { labelsIncomplete: true } : {}),
      body: typeof shown.body === "string" ? shown.body : "",
      // GitHub shows an empty description as null.
      ...(descriptionShown(shown.body) ? {} : { bodyIncomplete: true }),
      ...(targetState === undefined || targetState === CLOSED
        ? {}
        : {
            inTargetState:
              !isClosed && labels.some((name) => isSame(name, targetState)),
          }),
    };
  }

  async function removeStateLabels(
    number: string,
    names: readonly string[],
    stop: AbortSignal,
    deadline: AbortSignal,
    whyAborted: string,
  ): Promise<void> {
    for (const name of names) {
      if (stop.aborted) throw new Unanswered(whyAborted);
      const removed = await ask(
        `/issues/${number}/labels/${encodeURIComponent(name)}`,
        undefined,
        "DELETE",
        deadline,
      );
      if (
        removed.status !== 200 &&
        removed.status !== 204 &&
        removed.status !== 404
      )
        throw new Unanswered(
          `GitHub answered ${removed.status} to label removal`,
        );
    }
  }

  /** Leave an open issue in the state that the label `state` stands for, and
   * take the labels of the states it `replaces` away. */
  async function park(
    number: string,
    state: string,
    replaces: readonly string[],
    signal?: AbortSignal,
  ): Promise<Written> {
    const deadline = AbortSignal.timeout(PARK_MS);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const before = await issue(number, state, stop);
    if (before.isClosed)
      throw new StateStays(
        "The issue was closed meanwhile, so it stays closed",
      );

    // Stop before each mutation. Once sent, wait for its answer within the
    // overall deadline, even when the lease ends.
    if (!before.inTargetState) {
      if (stop.aborted) throw new Unanswered("The parking move was stopped");
      const added = await ask(
        `/issues/${number}/labels`,
        { labels: [state] },
        "POST",
        deadline,
      );
      if (added.status >= 400 && added.status < 500 && added.status !== 408)
        return { refused: added.status };
      if (added.status !== 200)
        throw new Unanswered(`GitHub answered ${added.status} to the label`);
    }

    await removeStateLabels(
      number,
      remainingStateLabels(before.labels, state, replaces),
      stop,
      deadline,
      "The parking move was stopped",
    );
    const shown = await issue(number, state, stop);
    if (
      !shown.inTargetState ||
      remainingStateLabels(shown.labels, state, replaces).length
    )
      throw new Unanswered("GitHub has not confirmed the parking move");
    return shown;
  }

  /** Close an issue found open, unless it was forge-closed before and has
   * been reopened since. */
  async function closeOpen(
    number: string,
    alreadyClosed: boolean,
    stop: AbortSignal,
    deadline: AbortSignal,
  ): Promise<
    | { readonly written: ObservedWrite; readonly labels: string[] }
    | { readonly refused: number }
  > {
    if (alreadyClosed)
      throw new StateStays(
        "The issue was reopened meanwhile, so it stays open",
      );
    if (stop.aborted) throw new Unanswered("The closing move was stopped");
    const patched = await ask(
      `/issues/${number}`,
      { state: "closed", state_reason: "completed" },
      "PATCH",
      deadline,
    );
    if (patched.status >= 400 && patched.status < 500 && patched.status !== 408)
      return { refused: patched.status };
    if (patched.status !== 200)
      throw new Unanswered(`GitHub answered ${patched.status} to the issue`);
    const body = object(patched.body);
    return { written: observed(body), labels: labelsOf(body) };
  }

  /** Close an open issue (or keep a forge-closed one closed) and clear any
   * leftover workflow state labels. */
  async function close(
    number: string,
    _targetState?: string,
    clearLabels: readonly string[] = [],
    signal?: AbortSignal,
    alreadyClosed = false,
  ): Promise<Written> {
    if (clearLabels.length === 0 && !alreadyClosed)
      return write(
        `/issues/${number}`,
        { state: "closed", state_reason: "completed" },
        "PATCH",
      );
    const deadline = AbortSignal.timeout(PARK_MS);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const before = await issue(number, undefined, stop);
    const closed = before.isClosed
      ? { written: before as ObservedWrite, labels: before.labels }
      : await closeOpen(number, alreadyClosed, stop, deadline);
    if ("refused" in closed) return closed;
    const leftover = remainingStateLabels(closed.labels, null, clearLabels);
    if (leftover.length === 0) return closed.written;
    await removeStateLabels(
      number,
      leftover,
      stop,
      deadline,
      "The closing move was stopped",
    );
    const shown = await issue(number, undefined, stop);
    if (
      !shown.isClosed ||
      remainingStateLabels(shown.labels, null, clearLabels).length
    )
      throw new Unanswered("GitHub has not confirmed the closing move");
    return shown;
  }

  return {
    park,
    canPark: async (number: string, _state: string) =>
      !(await issue(number)).isClosed,

    merge: githubMergeReader(
      forge,
      (branch) => takenFor ?? (branch && issueOfBranch(branch)),
      "merge-not-found",
    ),

    issue,

    /** Whether somebody reopened the issue since, and it is still open. */
    async reopened(number: string, sinceMs: number) {
      const shown = object(readable(await ask(`/issues/${number}`)));
      if (shown.state === "closed" || shown.state_reason !== "reopened")
        return false;
      for (let page = 1; ; page += 1) {
        const events = readable(
          await ask(`/issues/${number}/events?per_page=${PAGE}&page=${page}`),
        );
        if (!Array.isArray(events)) throw new Unanswered("GitHub sent no list");
        const isAfter = ({ event, created_at: at }: Json) =>
          event === "reopened" && momentOf(at) >= sinceMs;
        if (events.map(object).some(isAfter)) return true;
        if (events.length < PAGE) return false;
      }
    },

    commented: (number: string, mark: string, sinceMs: number) =>
      marked(
        `/issues/${number}/comments?since=${Temporal.Instant.fromEpochMilliseconds(sinceMs)}`,
        mark,
      ),

    /** The issue with the mark that this account filed. Issues are listed newest
     * first, so none that is older than the merge is read. */
    filed: (mark: string, sinceMs: number) =>
      marked(
        "/issues?state=all&sort=created&direction=desc",
        mark,
        ({ created_at: at }) => momentOf(at) < sinceMs,
        firstOwn,
      ),

    comment: (number: string, body: string) =>
      write(`/issues/${number}/comments`, { body }, "POST"),
    file: (title: string, body: string) =>
      write("/issues", { title, body }, "POST"),
    close,
  };
}

export type Tracker = ReturnType<typeof githubTracker>;
