import { describe, expect, test } from "bun:test";
import {
  namesNoUser,
  isTrustedAuthor,
  repositoryAuthorTrust,
  verifyGitHubComments,
} from "../trusted-authors.ts";

describe("GitHub repository author trust", () => {
  for (const association of ["MEMBER", "COLLABORATOR"]) {
    test(`a read-only ${association} cannot authorize a comment`, async () => {
      const trusted = repositoryAuthorTrust("example/repo", {
        readPermission: async () => "read",
      });
      expect(await trusted("reader", association)).toBe(false);
    });

    test(`a ${association} with write access can authorize a comment`, async () => {
      const trusted = repositoryAuthorTrust("example/repo", {
        readPermission: async () => "write",
      });
      expect(await trusted("writer", association)).toBe(true);
    });
  }

  test("a failed lookup leaves the comment readable with unknown author trust", async () => {
    let calls = 0;
    const trusted = repositoryAuthorTrust("example/repo", {
      readPermission: async () => {
        calls++;
        return null;
      },
    });
    const comments = [
      {
        user: { login: "Writer" },
        body: "first",
        author_association: "COLLABORATOR",
      },
      {
        user: { login: "writer" },
        body: "second",
        author_association: "COLLABORATOR",
      },
    ];
    const observed = await verifyGitHubComments(comments, trusted, () => true);
    expect(observed).toEqual(
      comments.map((comment) => ({
        ...comment,
        authorRepositoryWriter: null,
      })),
    );
    expect(calls).toBe(1);
  });

  test("the signed-in author needs no repository lookup", async () => {
    const trusted = repositoryAuthorTrust("example/repo", {
      readPermission: async () => {
        throw new Error("the signed-in author requires no lookup");
      },
    });
    expect(await trusted("Viewer", "NONE", "viewer")).toBe(true);
    expect(isTrustedAuthor("viewer", "NONE", "viewer")).toBe(true);
  });

  test("an association without permission evidence fails closed", () => {
    expect(isTrustedAuthor("writer", "OWNER", null)).toBe(false);
    expect(isTrustedAuthor("writer", "OWNER", null, true)).toBe(true);
  });
});

test("a login that is no user account settles as unable to write", () => {
  expect(
    namesNoUser('{"message":"some-bot is not a user","status":"404"}'),
  ).toBe(true);
  expect(namesNoUser('{"message":"Not Found","status":"404"}')).toBe(false);
  expect(namesNoUser("")).toBe(false);
});
