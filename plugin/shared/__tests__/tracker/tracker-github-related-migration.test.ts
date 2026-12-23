import { describe, expect, it } from "bun:test";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
  READ_FAILURES,
  writes,
} from "./github-fixtures.ts";

const ref = (n: number, repo = "acme/app") => ({
  number: n,
  repository: { nameWithOwner: repo },
});

interface Comment {
  id: string;
  body: string;
  authorAssociation: string;
  author?: { login: string; __typename: string };
  viewerDidAuthor?: boolean;
}

type Answer = (variables: Record<string, unknown>) => unknown;

/** An adapter whose repository keeps issues with comments and related links, and applies the writes. */
function repository(
  comments: Record<number, Comment[]>,
  links: Record<number, number[]> = {},
  opts: {
    uneditable?: Set<string>;
    refuse?: Set<string>;
    paginated?: boolean;
  } = {},
) {
  const numbers = [
    ...new Set([
      ...Object.keys(comments).map(Number),
      ...Object.keys(links).map(Number),
    ]),
  ].sort((a, b) => a - b);
  const linksOf = (n: number) => conn((links[n] ?? []).map((m) => ref(m)));
  const dated = (n: number) =>
    conn(
      (comments[n] ?? []).map((m) => ({
        ...m,
        createdAt: "2026-01-01T00:00:00Z",
      })),
    );
  const nodeOf = (id: unknown) => Number(String(id).slice(2));
  const answers: Record<string, Answer> = {
    TrackerLegacyRelated: () => ({
      repository: {
        issues: conn(
          numbers.map((n) => ({
            id: `I_${n}`,
            number: n,
            relatesTo: linksOf(n),
            comments: opts.paginated
              ? conn([], "more")
              : conn(comments[n] ?? []),
          })),
        ),
      },
    }),
    TrackerIssue: (v) =>
      oneIssue(
        issueNode({
          number: v.number as number,
          extra: {
            relatesTo: linksOf(v.number as number),
            blockedBy: conn([]),
            blocking: conn([]),
            duplicateOf: null,
            timelineItems: conn([]),
          },
        }),
      ),
    TrackerComments: (v) => ({
      repository: {
        issue: { id: `I_${v.number}`, comments: dated(v.number as number) },
      },
    }),
    TrackerCollaborator: ({ login }) => {
      if (login === "unknown") return READ_FAILURES.refusal;
      return collaborator(String(login), login === "reader" ? "READ" : "WRITE");
    },
    TrackerAddRelatesTo: (v) => {
      if (opts.refuse?.has(String(v.relatedIssueId)))
        throw new Error("refused");
      const a = nodeOf(v.issueId);
      const b = nodeOf(v.relatedIssueId);
      links[a] = [...(links[a] ?? []), b];
      links[b] = [...(links[b] ?? []), a];
      return {};
    },
    TrackerUpdateComment: (v) => {
      const id = String(v.id);
      if (opts.uneditable?.has(id)) throw new Error("not allowed");
      for (const comment of Object.values(comments).flat())
        if (comment.id === id) comment.body = String(v.body);
      return {};
    },
  };
  return gitHub((c) => answers[c.op]?.(c.variables) ?? {});
}

const collaborator = (login: string, permission: string) => ({
  repository: {
    collaborators: { edges: [{ permission, node: { login } }] },
  },
});

const legacy = (
  id: string,
  target: number,
  authorAssociation = "OWNER",
  login = "writer",
) => ({
  id,
  body: `<!-- jig:related acme/app#${target} -->\nRelated to acme/app#${target}.`,
  authorAssociation,
  author: { login, __typename: "User" },
});

describe("GitHub adapter: migrating related comments to native links", () => {
  it("converts each legacy comment once and a second run finds nothing", async () => {
    const comments = {
      1: [legacy("C1", 2)],
      2: [legacy("C2", 1)],
      3: [legacy("C3", 1)],
    };
    const links: Record<number, number[]> = {};
    const { t, calls } = repository(comments, links);
    const first = await t.migrateRelations?.();
    expect(first).toEqual({
      dryRun: false,
      scanned: 3,
      links: [
        { issue: "#1", related: "#2" },
        { issue: "#3", related: "#1" },
      ],
      converted: [
        { issue: "#1", related: "#2", comment: "C1" },
        { issue: "#2", related: "#1", comment: "C2" },
        { issue: "#3", related: "#1", comment: "C3" },
      ],
      unresolved: [],
      unmarked: [],
      skipped: [],
    });
    expect(links).toEqual({ 1: [2, 3], 2: [1], 3: [1] });
    expect(comments[1][0]?.body).toContain("jig:related-superseded");
    const written = writes(calls).length;
    const second = await t.migrateRelations?.();
    expect(second).toMatchObject({
      links: [],
      converted: [],
      unmarked: [],
      skipped: [],
    });
    expect(writes(calls).length).toBe(written);
    expect(await t.listRelations("#1")).toEqual([
      { type: "related", issue: "#2" },
      { type: "related", issue: "#3" },
    ]);
  });

  it("writes nothing on a dry run, and ignores a comment by a stranger", async () => {
    const comments = {
      1: [legacy("C1", 2), legacy("C9", 5, "NONE")],
    };
    const { t, calls } = repository(comments);
    const report = await t.migrateRelations?.({ dryRun: true });
    expect(report?.dryRun).toBe(true);
    expect(report?.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
    expect(report?.skipped).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });

  it.each([false, true])(
    "verifies marker authors' write access (paginated: %s)",
    async (paginated) => {
      const own = { ...legacy("C4", 5, "NONE"), viewerDidAuthor: true };
      const comments = {
        1: [
          legacy("C1", 2, "MEMBER", "reader"),
          legacy("C2", 3, "COLLABORATOR"),
          legacy("C3", 4, "OWNER", "unknown"),
          own,
          legacy("C5", 6, "MEMBER", "WRITER"),
          {
            ...legacy("C6", 7),
            author: { login: "unused", __typename: "User" },
            body: "No marker",
          },
          {
            ...legacy("C7", 8, "MEMBER", "helper"),
            author: { login: "helper", __typename: "Bot" },
            body: `${legacy("x", 8).body}\n${legacy("x", 8).body}\n${legacy("x", 9).body}`,
          },
          {
            id: "C8",
            body: legacy("x", 10).body,
            authorAssociation: "MEMBER",
          },
        ],
      };
      const { t, calls } = repository(comments, {}, { paginated });
      const report = await t.migrateRelations?.();
      expect(report?.converted.map((c) => c.comment)).toEqual([
        "C2",
        "C4",
        "C5",
      ]);
      expect(report?.skipped).toEqual([
        {
          issue: "#1",
          related: "#2",
          comment: "C1",
          reason: "no-write-access",
        },
        { issue: "#1", related: "#4", comment: "C3", reason: "unverified" },
        { issue: "#1", related: "#8", comment: "C7", reason: "unverified" },
        { issue: "#1", related: "#9", comment: "C7", reason: "unverified" },
        {
          issue: "#1",
          related: "#10",
          comment: "C8",
          reason: "no-write-access",
        },
      ]);
      expect(writes(calls)).toEqual([
        "TrackerAddRelatesTo",
        "TrackerUpdateComment",
        "TrackerAddRelatesTo",
        "TrackerUpdateComment",
        "TrackerAddRelatesTo",
        "TrackerUpdateComment",
      ]);
      const commentRead = paginated
        ? "TrackerComments"
        : "TrackerLegacyRelated";
      expect(calls.find((c) => c.op === commentRead)?.query).toContain(
        "author { __typename login }",
      );
      const lookups = calls.filter((c) => c.op === "TrackerCollaborator");
      expect(lookups.map((c) => c.variables)).toEqual([
        { owner: "acme", name: "app", login: "reader" },
        { owner: "acme", name: "app", login: "writer" },
        { owner: "acme", name: "app", login: "unknown" },
      ]);
    },
  );

  it("only marks the comment when the link is already native, and resumes after a failed edit", async () => {
    const comments = { 1: [legacy("C1", 2)] };
    const links: Record<number, number[]> = { 1: [2], 2: [1] };
    const { t, calls } = repository(comments, links, {
      uneditable: new Set(["C1"]),
    });
    const stuck = await t.migrateRelations?.();
    expect(stuck?.links).toEqual([]);
    expect(stuck?.unmarked).toEqual([
      { issue: "#1", related: "#2", comment: "C1", reason: "not allowed" },
    ]);
    expect(writes(calls)).toEqual(["TrackerUpdateComment"]);
  });

  it("reports a comment naming an issue that is gone", async () => {
    const comments = { 1: [legacy("C1", 2)] };
    // Every target issue lookup finds nothing.
    const gone = gitHub((c) => {
      if (c.op === "TrackerLegacyRelated")
        return {
          repository: {
            issues: conn([
              {
                id: "I_1",
                number: 1,
                relatesTo: conn([]),
                comments: conn(comments[1]),
              },
            ]),
          },
        };
      if (c.op === "TrackerCollaborator")
        return collaborator("writer", "WRITE");
      return oneIssue(null);
    });
    const report = await gone.t.migrateRelations?.();
    expect(report?.unresolved).toEqual([
      {
        issue: "#1",
        related: "#2",
        why: "the issue does not exist or is not visible",
      },
    ]);
    expect(report?.converted).toEqual([]);
    expect(writes(gone.calls)).toEqual([]);
  });

  it("keeps the markers of a comment's other links when one cannot be converted", async () => {
    const comments = {
      1: [
        {
          ...legacy("C1", 2),
          body: `${legacy("x", 2).body}\n${legacy("x", 3).body}`,
        },
      ],
    };
    const links: Record<number, number[]> = {};
    const { t } = repository(comments, links, { refuse: new Set(["I_3"]) });
    const report = await t.migrateRelations?.();
    expect(report?.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
    expect(report?.unresolved).toEqual([
      { issue: "#1", related: "#3", why: "refused" },
    ]);
    expect(comments[1][0]?.body).toContain("jig:related-superseded acme/app#2");
    expect(comments[1][0]?.body).toContain("<!-- jig:related acme/app#3 -->");
    // The pair GitHub refused does not stop the issues after it.
    expect(report?.scanned).toBe(1);
  });
});
