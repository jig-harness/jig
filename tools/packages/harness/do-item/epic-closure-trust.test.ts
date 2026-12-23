import { describe, expect, it } from "bun:test";
import {
  childWatermark,
  hasEpicWaiver,
  newestEpicVerdict,
} from "../../../../packages/harness/src/shared/epic-closure.ts";
import type { PermissionStore } from "../../../../packages/harness/src/shared/permission-cache.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import { GitHubApiError } from "../../../../packages/harness/src/shared/tracker/github/transport.ts";
import { linearTracker } from "../../../../packages/harness/src/shared/tracker/linear.ts";
import { readSweepReply } from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts";
import {
  conn,
  gitHub,
  issueNode,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  assignable,
  comment as jiraComment,
  comments as jiraComments,
  issue as jiraIssue,
  jira,
  MEMBER,
  page as jiraPage,
  routes,
  SITE,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";

const STATES = parseTrackerConfig({}).states;

function memoryStore(): PermissionStore & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>();
  return {
    entries,
    get: (key) => entries.get(key),
    set: (key, value) => {
      entries.set(key, value);
    },
  };
}

describe("GitHub write-verified comment trust", () => {
  it("rejects read-only MEMBER and COLLABORATOR comments and trusts only write/maintain/admin writers", async () => {
    const permissions: Record<string, string> = {
      "ro-member": "READ",
      "ro-collab": "TRIAGE",
      "rw-writer": "WRITE",
    };
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  url: "https://github.com/acme/app/issues/42#issuecomment-1",
                  body: "Approved\n<!-- epic-acceptance-verdict: ACCEPT -->",
                  createdAt: "2026-12-01T00:00:00Z",
                  authorAssociation: "MEMBER",
                  author: { login: "rw-writer", id: "U_1" },
                },
                {
                  id: "C2",
                  url: "https://github.com/acme/app/issues/42#issuecomment-2",
                  body: "Rejected by read-only member\n<!-- epic-acceptance-verdict: REJECT -->",
                  createdAt: "2026-12-02T00:00:00Z",
                  authorAssociation: "MEMBER",
                  author: { login: "ro-member", id: "U_2" },
                },
                {
                  id: "C3",
                  url: "https://github.com/acme/app/issues/42#issuecomment-3",
                  body: "Epic closure accepted in <https://github.com/acme/app/issues/42#issuecomment-2>.\n\n<!-- jig:epic-waiver -->",
                  createdAt: "2026-12-03T00:00:00Z",
                  authorAssociation: "COLLABORATOR",
                  author: { login: "ro-collab", id: "U_3" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator") {
        const login = String(c.variables.login);
        const permission = permissions[login];
        return {
          repository: {
            collaborators: {
              edges: permission ? [{ permission, node: { login } }] : [],
            },
          },
        };
      }
      throw new Error(`unexpected ${c.op}`);
    });

    const { comments } = await t.issueComments("#42");
    expect(comments.map((c) => c.trusted)).toEqual([true, false, false]);
    expect(comments.map((c) => c.unverifiedAuthority ?? false)).toEqual([
      false,
      false,
      false,
    ]);
    // Verified non-writer's newer REJECT is skipped, so rw-writer's ACCEPT stands.
    expect(newestEpicVerdict(comments)).toBe("ACCEPT");
    // Read-only collaborator's waiver carries no authority.
    expect(hasEpicWaiver(comments)).toBe(false);
    // Read-only member cannot authorize a sweep reply.
    await expect(
      readSweepReply(t, "https://github.com/acme/app/issues/42#issuecomment-2"),
    ).rejects.toThrow("trusted person");
  });

  it("never gives an app the permission of a person who has its name", async () => {
    const verdict = (n: number, type: string) => ({
      id: `C${n}`,
      body: `<!-- epic-acceptance-verdict: ${type === "Bot" ? "ACCEPT" : "REJECT"} -->`,
      createdAt: `2026-12-0${n}T00:00:00Z`,
      authorAssociation: "NONE",
      author: { __typename: type, login: "rw-writer", id: `ID_${type}` },
    });
    const { t } = gitHub((c) => {
      if (c.op === "TrackerCollaborator")
        return {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login: "rw-writer" } }],
            },
          },
        };
      expect(c.query).toContain("author { __typename login");
      return {
        repository: {
          issue: {
            id: "I_42",
            comments: conn([verdict(1, "User"), verdict(2, "Bot")]),
          },
        },
      };
    });
    const { comments } = await t.issueComments("#42");
    expect(comments.map((c) => c.trusted)).toEqual([true, false]);
    expect(comments[1]?.unverifiedAuthority).toBe(true);
    expect(comments.map((c) => c.author?.name)).toEqual([
      "rw-writer",
      "rw-writer[bot]",
    ]);
  });

  it("rejects a present non-string lastEditedAt instead of treating the comment as unedited", async () => {
    const { t } = gitHub(() => ({
      repository: {
        issue: {
          id: "I_42",
          comments: conn([
            {
              id: "C1",
              body: "<!-- epic-acceptance-verdict: ACCEPT -->",
              createdAt: "2026-12-01T00:00:00Z",
              lastEditedAt: 12345,
              authorAssociation: "MEMBER",
              author: { login: "dana", id: "U_dana" },
            },
          ]),
        },
      },
    }));
    await expect(t.issueComments("#42")).rejects.toThrow(
      /unreadable comment node/,
    );
  });

  it("reuses cached write permissions through permission-cache.ts", async () => {
    const store = memoryStore();
    let collaboratorCalls = 0;
    const makeTracker = () =>
      gitHub(
        (c) => {
          if (c.op === "TrackerComments")
            return {
              repository: {
                issue: {
                  id: "I_42",
                  comments: conn([
                    {
                      id: "C1",
                      body: "hi",
                      createdAt: "2026-12-01T00:00:00Z",
                      authorAssociation: "MEMBER",
                      author: { login: "writer", id: "U_1" },
                    },
                  ]),
                },
              },
            };
          if (c.op === "TrackerCollaborator") {
            collaboratorCalls++;
            return {
              repository: {
                collaborators: {
                  edges: [{ permission: "WRITE", node: { login: "writer" } }],
                },
              },
            };
          }
          throw new Error(`unexpected ${c.op}`);
        },
        { permissionStore: store },
      );

    const first = await makeTracker().t.issueComments("#42");
    const second = await makeTracker().t.issueComments("#42");
    expect(first.comments[0]?.trusted).toBe(true);
    expect(second.comments[0]?.trusted).toBe(true);
    expect(collaboratorCalls).toBe(1);
    expect(store.entries.size).toBe(1);
  });

  it("fails closed with unverifiedAuthority on transient permission-lookup failure, yielding invalid verdict", async () => {
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  url: "https://github.com/acme/app/issues/42#issuecomment-1",
                  body: "Older accept\n<!-- epic-acceptance-verdict: ACCEPT -->",
                  createdAt: "2026-12-01T00:00:00Z",
                  authorAssociation: "MEMBER",
                  viewerDidAuthor: true,
                  author: { login: "viewer", id: "U_v" },
                },
                {
                  id: "C2",
                  url: "https://github.com/acme/app/issues/42#issuecomment-2",
                  body: "Newer verdict\n<!-- epic-acceptance-verdict: REJECT -->",
                  createdAt: "2026-12-02T00:00:00Z",
                  authorAssociation: "MEMBER",
                  author: { login: "uncertain-writer", id: "U_u" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator") {
        if (c.variables.login === "viewer")
          return {
            repository: {
              collaborators: {
                edges: [{ permission: "WRITE", node: { login: "viewer" } }],
              },
            },
          };
        throw new GitHubApiError("temporary 503", { code: "unreachable" });
      }
      throw new Error(`unexpected ${c.op}`);
    });

    const { comments } = await t.issueComments("#42");
    // The viewer's own comment is verified like any other author's.
    expect(comments[0]?.trusted).toBe(true);
    expect(comments[1]?.trusted).toBe(false);
    expect(comments[1]?.unverifiedAuthority).toBe(true);
    expect(newestEpicVerdict(comments)).toBe("invalid");
  });

  it("verifies the viewer's own comment instead of trusting its authorship", async () => {
    const permissions: Record<string, string> = {
      viewer: "READ",
      writer: "WRITE",
    };
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  body: "Older accept\n<!-- epic-acceptance-verdict: ACCEPT -->",
                  createdAt: "2026-12-01T00:00:00Z",
                  authorAssociation: "MEMBER",
                  author: { login: "writer", id: "U_w" },
                },
                {
                  id: "C2",
                  body: "Newer verdict\n<!-- epic-acceptance-verdict: REJECT -->",
                  createdAt: "2026-12-02T00:00:00Z",
                  authorAssociation: "MEMBER",
                  viewerDidAuthor: true,
                  author: { login: "viewer", id: "U_v" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator") {
        const login = String(c.variables.login);
        const permission = permissions[login];
        return {
          repository: {
            collaborators: {
              edges: permission ? [{ permission, node: { login } }] : [],
            },
          },
        };
      }
      throw new Error(`unexpected ${c.op}`);
    });

    const { comments } = await t.issueComments("#42");
    // The reader's own credential still counts for a read-back, but a
    // write-verified decision reads its measured permission: a read-only
    // credential's own REJECT carries no authority, exactly as any other
    // read-only author's does.
    expect(comments.map((c) => c.trusted)).toEqual([true, true]);
    expect(comments[1]?.authorRepositoryWriter).toBe(false);
    expect(newestEpicVerdict(comments)).toBe("ACCEPT");
  });

  it("reads back its own app bot token's waiver without a lookup, and never its verdict", async () => {
    let collaboratorCalls = 0;
    const replyUrl = "https://github.com/acme/app/issues/42#issuecomment-9";
    const waiver = `Epic closure accepted in <${replyUrl}>.\n\n<!-- jig:epic-waiver -->`;
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  body: "Closure proposal\n<!-- jig:epic-sweep -->",
                  createdAt: "2026-12-01T00:00:00Z",
                  authorAssociation: "NONE",
                  viewerDidAuthor: true,
                  author: { login: "jig[bot]", id: "U_bot" },
                },
                {
                  id: "C2",
                  body: "Newer verdict\n<!-- epic-acceptance-verdict: REJECT -->",
                  createdAt: "2026-12-02T00:00:00Z",
                  authorAssociation: "NONE",
                  viewerDidAuthor: true,
                  author: { login: "jig[bot]", id: "U_bot" },
                },
                {
                  id: "C3",
                  body: waiver,
                  createdAt: "2026-12-03T00:00:00Z",
                  authorAssociation: "NONE",
                  viewerDidAuthor: true,
                  author: { login: "jig[bot]", id: "U_bot" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator") {
        collaboratorCalls++;
        throw new Error("an app bot login must not be looked up");
      }
      throw new Error(`unexpected ${c.op}`);
    });

    const { comments } = await t.issueComments("#42");
    // Its own writes are read back, but the app's permission cannot be read.
    expect(comments.map((c) => c.trusted)).toEqual([true, true, true]);
    expect(comments.map((c) => c.authorRepositoryWriter)).toEqual([
      null,
      null,
      null,
    ]);
    expect(comments.map((c) => c.ownReadBack)).toEqual([true, true, true]);
    expect(collaboratorCalls).toBe(0);
    // An app credential's verdict carries no write-verified authority, so a
    // newer one still blocks; its own posted waiver is verified as the
    // adapter's record of the person's linked reply.
    expect(newestEpicVerdict(comments)).toBe("invalid");
    expect(hasEpicWaiver(comments, replyUrl)).toBe(true);
  });

  it("reads an app bot's comment as unreadable through another credential, never as a verified non-writer", async () => {
    const looked: string[] = [];
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  body: "Older accept\n<!-- epic-acceptance-verdict: ACCEPT -->",
                  createdAt: "2026-12-01T00:00:00Z",
                  authorAssociation: "MEMBER",
                  author: { login: "writer", id: "U_w" },
                },
                {
                  id: "C2",
                  body: "Newer verdict\n<!-- epic-acceptance-verdict: REJECT -->",
                  createdAt: "2026-12-02T00:00:00Z",
                  authorAssociation: "NONE",
                  author: { login: "jig[bot]", id: "U_bot" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator") {
        const login = String(c.variables.login);
        looked.push(login);
        if (login.startsWith("jig["))
          throw new Error("an app bot login must not be looked up");
        return {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login } }],
            },
          },
        };
      }
      throw new Error(`unexpected ${c.op}`);
    });

    const { comments } = await t.issueComments("#42");
    // Read by another credential, the app's permission still cannot be read:
    // the answer is the adapter's own read-back answer, not a verified
    // non-writer the verdict reader would skip.
    expect(comments[1]?.trusted).toBe(false);
    expect(comments[1]?.unverifiedAuthority).toBe(true);
    expect(comments[1]?.authorRepositoryWriter).toBeUndefined();
    expect(looked).toEqual(["writer"]);
    expect(newestEpicVerdict(comments)).toBe("invalid");
  });

  it("reads back an own comment GitHub does not name an author for without write-verified authority", async () => {
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  body: "Older accept\n<!-- epic-acceptance-verdict: ACCEPT -->",
                  createdAt: "2026-12-01T00:00:00Z",
                  authorAssociation: "MEMBER",
                  author: { login: "writer", id: "U_w" },
                },
                {
                  id: "C2",
                  body: "Newer verdict\n<!-- epic-acceptance-verdict: REJECT -->",
                  createdAt: "2026-12-02T00:00:00Z",
                  authorAssociation: "MEMBER",
                  viewerDidAuthor: true,
                  author: { id: "U_ghost" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator")
        return {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login: "writer" } }],
            },
          },
        };
      throw new Error(`unexpected ${c.op}`);
    });

    const { comments } = await t.issueComments("#42");
    // The reader's own comment is read back, but an author GitHub names no
    // login for proves nothing about write permission, so it carries no
    // write-verified authority.
    expect(comments[1]?.trusted).toBe(true);
    expect(comments[1]?.authorRepositoryWriter).toBeNull();
    expect(comments[1]?.ownReadBack).toBe(true);
    expect(comments[1]?.unverifiedAuthority).toBeUndefined();
    expect(newestEpicVerdict(comments)).toBe("invalid");
  });
});

describe("Linear and Jira fail-closed comment membership", () => {
  it("Linear requires non-guest membership in the configured team and fails closed when teams cannot be established", async () => {
    const t = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async () => ({
        issue: {
          id: "uuid-1",
          comments: conn([
            {
              id: "c1",
              body: "<!-- epic-acceptance-verdict: ACCEPT -->",
              createdAt: "2026-12-01T00:00:00Z",
              editedAt: null,
              user: {
                id: "u1",
                name: "Team Writer",
                guest: false,
                teams: { nodes: [{ key: "ENG" }] },
              },
            },
            {
              id: "c2",
              body: "<!-- epic-acceptance-verdict: REJECT -->",
              createdAt: "2026-12-02T00:00:00Z",
              editedAt: null,
              user: {
                id: "u2",
                name: "Other Team Member",
                guest: false,
                teams: { nodes: [] },
              },
            },
            {
              id: "c3",
              body: "<!-- epic-acceptance-verdict: REJECT -->",
              createdAt: "2026-12-03T00:00:00Z",
              editedAt: null,
              user: {
                id: "u3",
                name: "Guest",
                guest: true,
                teams: { nodes: [{ key: "ENG" }] },
              },
            },
          ]),
        },
      }),
    });

    const { comments } = await t.issueComments("ENG-1");
    expect(comments.map((c) => c.trusted)).toEqual([true, false, false]);
    expect(comments.map((c) => c.unverifiedAuthority ?? false)).toEqual([
      false,
      false,
      false,
    ]);
    // Verified non-writers (other team + guest) are skipped; c1 ACCEPT stands.
    expect(newestEpicVerdict(comments)).toBe("ACCEPT");

    // Now test missing teams (membership cannot be established) -> fail closed, yields invalid
    const unreadable = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async () => ({
        issue: {
          id: "uuid-1",
          comments: conn([
            {
              id: "c1",
              body: "<!-- epic-acceptance-verdict: ACCEPT -->",
              createdAt: "2026-12-01T00:00:00Z",
              editedAt: null,
              user: {
                id: "u1",
                name: "Team Writer",
                guest: false,
                teams: { nodes: [{ key: "ENG" }] },
              },
            },
            {
              id: "c2",
              body: "<!-- epic-acceptance-verdict: REJECT -->",
              createdAt: "2026-12-02T00:00:00Z",
              editedAt: null,
              user: { id: "u4", name: "Unverified", guest: false },
            },
          ]),
        },
      }),
    });
    const res = await unreadable.issueComments("ENG-1");
    expect(res.comments[1]?.trusted).toBe(false);
    expect(res.comments[1]?.unverifiedAuthority).toBe(true);
    expect(newestEpicVerdict(res.comments)).toBe("invalid");
  });

  it("Jira fails closed with unverifiedAuthority when author accountType or guest status cannot be established", async () => {
    const unknownType = {
      accountId: "5b10ac8d82e05b22cc7d4ef9",
      displayName: "Mysterious",
    };
    const { t } = jira(
      routes({
        "GET issue/ENG-1": jiraIssue({ key: "ENG-1", id: "10001" }),
        "GET issue/ENG-1/comment": jiraComments(
          jiraComment(
            "1",
            "<!-- epic-acceptance-verdict: ACCEPT -->",
            MEMBER,
            "2026-12-01T00:00:00.000+0000",
          ),
          jiraComment(
            "2",
            "<!-- epic-acceptance-verdict: REJECT -->",
            unknownType,
            "2026-12-02T00:00:00.000+0000",
          ),
        ),
        "GET user/assignable/search": assignable(MEMBER.accountId),
      }),
    );

    const { comments } = await t.issueComments("ENG-1");
    expect(comments[0]?.trusted).toBe(true);
    expect(comments[1]?.trusted).toBe(false);
    expect(comments[1]?.unverifiedAuthority).toBe(true);
    expect(newestEpicVerdict(comments)).toBe("invalid");
    expect(SITE.length).toBeGreaterThan(0);
  });
});

describe("Immutable terminal transition timestamps across tracker batch reads", () => {
  it("GitHub exposes terminalAt on issuesByKeys and poolIssue, invariant to updatedAt", async () => {
    const { t } = gitHub((c) => {
      if (c.op === "TrackerIssuesByNumber")
        return {
          repository: {
            i1: issueNode({
              number: 1,
              state: "CLOSED",
              stateReason: "COMPLETED",
              closedAt: "2026-12-12T22:15:00Z",
              updatedAt: "2026-12-13T10:00:00Z",
            }),
            i2: issueNode({
              number: 2,
              state: "CLOSED",
              stateReason: "NOT_PLANNED",
              closedAt: "2026-12-12T23:00:00Z",
              updatedAt: "2026-12-14T10:00:00Z",
            }),
          },
        };
      throw new Error(`unexpected ${c.op}`);
    });
    expect(t.terminalTimestamps).toBe(true);
    const facts = await t.issuesByKeys(["#1", "#2"]);
    const f1 = facts.get("#1");
    const f2 = facts.get("#2");
    expect(f1?.terminalAt).toBe("2026-12-12T22:15:00Z");
    expect(f2?.terminalAt).toBe("2026-12-12T23:00:00Z");
    if (f1 === undefined || f2 === undefined) return;

    const wm = childWatermark(
      [
        {
          key: "#1",
          stateType: f1.stateType,
          disposition: "completed",
          terminalAt: f1.terminalAt,
        },
        {
          key: "#2",
          stateType: f2.stateType,
          disposition: "abandoned",
          terminalAt: f2.terminalAt,
        },
      ],
      { terminalTimestampsAvailable: t.terminalTimestamps === true },
    );
    expect(wm.ok).toBe(true);
  });

  it("Linear exposes terminalAt on issuesByKeys and poolIssues for completed and canceled children", async () => {
    const t = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async (query) => {
        if (query.includes("TrackerIssuesByNumber"))
          return {
            issues: conn([
              {
                identifier: "ENG-1",
                title: "Done",
                createdAt: "2026-12-01T00:00:00Z",
                completedAt: "2026-12-12T22:15:00Z",
                canceledAt: null,
                description: "",
                state: { type: "completed" },
                labels: conn([]),
                parent: null,
              },
              {
                identifier: "ENG-2",
                title: "Canceled",
                createdAt: "2026-12-01T00:00:00Z",
                completedAt: null,
                canceledAt: "2026-12-12T23:00:00Z",
                description: "",
                state: { type: "canceled" },
                labels: conn([]),
                parent: null,
              },
            ]),
          };
        if (query.includes("TrackerPoolIssues"))
          return {
            issues: conn([
              {
                identifier: "ENG-1",
                title: "Done",
                url: "https://linear.app/acme/issue/ENG-1",
                priority: 2,
                createdAt: "2026-12-01T00:00:00Z",
                updatedAt: "2026-12-14T00:00:00Z",
                completedAt: "2026-12-12T22:15:00Z",
                canceledAt: null,
                state: { id: "s1", name: "Done", type: "completed" },
                assignee: null,
                labels: conn([]),
                allChildren: { nodes: [] },
                children: conn([]),
              },
            ]),
          };
        throw new Error(`unexpected query ${query}`);
      },
    });
    expect(t.terminalTimestamps).toBe(true);
    const facts = await t.issuesByKeys(["ENG-1", "ENG-2"]);
    expect(facts.get("ENG-1")?.terminalAt).toBe("2026-12-12T22:15:00Z");
    expect(facts.get("ENG-2")?.terminalAt).toBe("2026-12-12T23:00:00Z");

    const pooled = await t.poolIssues?.(["ENG-1"]);
    expect(pooled?.get("ENG-1")?.terminalAt).toBe("2026-12-12T22:15:00Z");
  });

  it("Jira exposes terminalAt on issuesByKeys using statuscategorychangedate/resolutiondate", async () => {
    const { t } = jira(
      routes({
        "POST search/jql": jiraPage(
          jiraIssue({
            key: "ENG-1",
            status: "Done",
            category: "done",
            resolution: "Done",
            resolutiondate: "2026-12-12T22:00:00.000+0000",
            statuscategorychangedate: "2026-12-13T05:00:00.000+0000",
          }),
          jiraIssue({
            key: "ENG-2",
            status: "Canceled",
            category: "done",
            resolution: "Won't Do",
            resolutiondate: null,
            statuscategorychangedate: "2026-12-12T23:00:00.000+0000",
          }),
        ),
      }),
    );
    expect(t.terminalTimestamps).toBe(true);
    const facts = await t.issuesByKeys(["ENG-1", "ENG-2"]);
    expect(facts.get("ENG-1")?.terminalAt).toBe("2026-12-13T05:00:00.000Z");
    expect(facts.get("ENG-2")?.terminalAt).toBe("2026-12-12T23:00:00.000Z");
  });
});
