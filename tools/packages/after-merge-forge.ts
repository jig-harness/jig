// Scope: what a person does with the pull requests of the loopback forge, and
// its issues, as the three programs that read them see them: the Hub's reader,
// the host's own `gh` and the publisher, which comments, files and closes.
import { isRecord } from "../../plugin/shared/guards.ts";
import type { Forge } from "./first-run-forge.ts";

interface Written {
  readonly body: string;
  readonly html_url?: string;
  readonly author_association?: string;
  readonly user?: object;
  readonly created_at: string;
  updated_at: string;
}
interface Issue extends Written {
  readonly number: number;
  readonly node_id: string;
  readonly title: string;
  readonly repository_url: string;
  readonly labels: readonly string[];
  state: "open" | "closed";
}
type Ended =
  | { readonly state: "MERGED"; readonly sha: string; readonly at: string }
  | { readonly state: "CLOSED" };

/** Who writes the comments: an account that can write to the repository. */
const WRITER = { type: "User", login: "maintainer", id: 42 };

/** GitHub's answer about what an account may do. */
export const permissionAnswer = (login: string | undefined) =>
  login === WRITER.login
    ? Response.json({ permission: "write", role_name: "write", user: WRITER })
    : Response.json({ message: "Not Found" }, { status: 404 });

const now = () => Temporal.Now.instant().toString();
/** What a person reads of a text, without its hidden mark. */
const seen = (body: string) => body.replace(/<!--[\s\S]*?-->/g, "").trim();

export function openTracker(forge: Forge, repo: string) {
  const issues: Issue[] = [];
  const comments = new Map<number, Written[]>();
  const ends = new Map<number, Ended>();
  const pullOf = (number: number) =>
    forge.pulls.find((pull) => pull.number === number);

  function open(number: number, title: string, body: string): Issue {
    const at = now();
    const issue: Issue = {
      number,
      node_id: `issue-node-${number}`,
      title,
      body,
      state: "open",
      repository_url: `https://api.github.com/repos/${repo}`,
      html_url: `https://github.com/${repo}/issues/${number}`,
      labels: [],
      created_at: at,
      updated_at: at,
    };
    issues.push(issue);
    comments.set(number, []);
    return issue;
  }

  const reopenings = new Map<number, object[]>();
  const state = {
    /** What happens after a comment is there and before the forge says so. */
    afterComment: (() => undefined) as () => Promise<void> | void,
    /** What happens after an issue is filed, after one is closed, or after a pull is read. */
    afterFiling: (() => undefined) as () => Promise<void> | void,
    afterClose: (() => undefined) as () => Promise<void> | void,
    afterPullRead: undefined as (() => Promise<void> | void) | undefined,
    /** How many requests wrote something. */
    writes: 0,
    /** What the description of every pull request says. */
    pullText: "Why.",
    followupThreads: undefined as object | undefined,
  };

  async function shownPull(number: number) {
    const pull = pullOf(number);
    if (!pull) return Response.json({}, { status: 404 });
    const end = ends.get(number);
    const isMerged = end?.state === "MERGED";
    const response = Response.json({
      number,
      title: pull.title,
      body: state.pullText,
      merged: isMerged,
      merge_commit_sha: isMerged ? end.sha : null,
      merged_at: isMerged ? end.at : null,
      state: end ? "closed" : "open",
      labels: [],
      head: {
        ref: pull.head,
        sha: forge.head(pull.head),
        repo: { full_name: repo },
      },
      base: { ref: pull.base, sha: forge.baseSha },
    });
    await state.afterPullRead?.();
    return response;
  }

  async function write(request: Request, issue: Issue | undefined) {
    const given: unknown = await request.json();
    const { title, body } = isRecord(given) ? given : {};
    state.writes += 1;
    if (!issue) {
      const filed = open(200 + issues.length, String(title), String(body));
      await state.afterFiling();
      return Response.json(filed, { status: 201 });
    }
    const at = now();
    issue.updated_at = at;
    if (request.method === "PATCH") {
      issue.state = "closed";
      await state.afterClose();
      return Response.json(issue);
    }
    const comment = {
      body: String(body),
      user: WRITER,
      created_at: at,
      updated_at: at,
      html_url: `${issue.html_url}#issuecomment-${state.writes}`,
    };
    comments.get(issue.number)?.push(comment);
    await state.afterComment();
    return Response.json(comment, { status: 201 });
  }

  forge.tracker = async (request, path) => {
    const [, kind, number, part] = path.split("/");
    if (kind === "pulls" && number) return shownPull(Number(number));
    if (kind === "collaborators") return permissionAnswer(number);
    if (kind !== "issues") return undefined;
    const issue = issues.find((one) => one.number === Number(number));
    if (number && !issue) return Response.json({}, { status: 404 });
    if (request.method !== "GET") return await write(request, issue);
    if (!issue) return Response.json(issues.toReversed());
    if (part === "events")
      return Response.json(reopenings.get(issue.number) ?? []);
    return Response.json(
      part === "comments" ? comments.get(issue.number) : issue,
    );
  };

  /** Whom GitHub names as the author of an issue. A follow-up files from 200. */
  forge.graphql = async (request) => {
    const asked: unknown = await request.json();
    const variables = isRecord(asked) ? asked.variables : undefined;
    const ids = isRecord(variables) ? variables.ids : undefined;
    const nodes = Array.isArray(ids)
      ? ids.map((id) => {
          const issue = issues.find(({ node_id }) => node_id === id);
          return issue ? { id, viewerDidAuthor: issue.number >= 200 } : null;
        })
      : [];
    return Response.json({ data: { nodes } });
  };

  return Object.assign(state, {
    open: (number: number) => open(number, "Sample issue", "Say more."),
    merge(number: number, how: "merge" | "squash") {
      const pull = pullOf(number);
      const sha = forge.merge(pull?.head ?? "", how, pull?.base);
      ends.set(number, { state: "MERGED", sha, at: now() });
      return sha;
    },
    close: (number: number) => ends.set(number, { state: "CLOSED" }),
    reopen(number: number) {
      const issue = issues.find((one) => one.number === number);
      if (!issue) return;
      Object.assign(issue, { state: "open", state_reason: "reopened" });
      reopenings.set(number, [{ event: "reopened", created_at: now() }]);
    },
    comment(number: number, body: string, author_association = "MEMBER") {
      const at = now();
      comments.get(number)?.push({
        body,
        author_association,
        user: WRITER,
        created_at: at,
        updated_at: at,
      });
    },

    /** Its author writes a comment anew. */
    edit(number: number, index: number, body: string) {
      const comment = comments.get(number)?.[index];
      if (comment) Object.assign(comment, { body, updated_at: now() });
    },

    /** What the Hub's reader gets for a pull request. */
    read(number: number) {
      const pull = pullOf(number);
      if (!pull) return undefined;
      const end = ends.get(number);
      return {
        state: end?.state ?? "OPEN",
        isDraft: true,
        headRefOid: forge.head(pull.head),
        baseRefOid: forge.baseSha,
        baseRefName: pull.base,
        mergeable: "UNKNOWN",
        mergedAt: end?.state === "MERGED" ? end.at : null,
        mergeCommit:
          end?.state === "MERGED"
            ? {
                oid: end.sha,
                parents: {
                  nodes: forge
                    .show("-s", "--format=%P", end.sha)
                    .split(" ")
                    .map((oid) => ({ oid })),
                },
              }
            : null,
        followupThreads: state.followupThreads,
      };
    },
    /** Every comment on an issue or a pull request, with its hidden marks. */
    comments: (number: number) =>
      (comments.get(number) ?? []).map(
        ({ body, author_association, created_at }) => ({
          body,
          authorAssociation: author_association,
          author: {
            __typename: WRITER.type,
            login: WRITER.login,
            databaseId: WRITER.id,
          },
          createdAt: created_at,
        }),
      ),
    openPulls: () =>
      forge.pulls.map(({ number }) => number).filter((one) => !ends.has(one)),

    /** An issue as a person finds it. */
    issue: (number: number) => ({
      state: issues.find((one) => one.number === number)?.state,
      comments: comments.get(number)?.map(({ body }) => seen(body)),
    }),
    /** What was filed by a follow-up. */
    filed: () =>
      issues
        .filter(({ number }) => number >= 200)
        .map(({ title, body }) => ({ title, body: seen(body) })),
  });
}

export type Tracker = ReturnType<typeof openTracker>;
