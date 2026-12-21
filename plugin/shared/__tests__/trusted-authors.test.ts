import { describe, expect, test } from "bun:test";
import {
  namesNoUser,
  isTrustedAuthor,
  repositoryAuthorTrust,
  verifyGitHubComments,
} from "../../../packages/harness/src/shared/trusted-authors.ts";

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

  test("an app bot's permission cannot be read, whoever reads it", async () => {
    let calls = 0;
    const trusted = repositoryAuthorTrust("example/repo", {
      readPermission: async () => {
        calls++;
        return "write";
      },
    });
    // The collaborators endpoint refuses every app bot login, so the answer is
    // unreadable rather than the verified non-writer another credential's
    // read-back of the same comment would otherwise become.
    expect(await trusted("jig[bot]", "NONE", "someone")).toBe(null);
    expect(calls).toBe(0);
    // The adapter's own read of its app bot write is no lookup either.
    expect(await trusted("jig[bot]", "NONE", "jig[bot]")).toBe(true);
    expect(calls).toBe(0);
  });

  test("a bot author from a GraphQL listing, without its [bot] suffix, needs no lookup", async () => {
    const asked: string[] = [];
    const trusted = repositoryAuthorTrust("example/repo", {
      readPermission: async (_repo, login) => {
        asked.push(login);
        return "write";
      },
      permissionStore: null,
    });
    const comments = [
      {
        author: { login: "jig", __typename: "Bot" },
        authorAssociation: "NONE",
      },
      {
        author: { login: "person", __typename: "User" },
        authorAssociation: "NONE",
      },
      { author: { login: "unknown" }, authorAssociation: "NONE" },
    ];
    const observed = await verifyGitHubComments(comments, trusted, () => true);
    // The bot reads as the suffixed login does: unreadable, never a writer.
    expect(observed.map((c) => c.authorRepositoryWriter)).toEqual([
      null,
      true,
      true,
    ]);
    // A user account and an author whose type is missing are still read.
    expect(asked).toEqual(["person", "unknown"]);
    // The account the credential signs in as stays trusted, named either way.
    expect(await trusted("jig", "NONE", "jig[bot]", "Bot")).toBe(true);
    expect(asked).toEqual(["person", "unknown"]);
  });

  test("an app named like a person is never read as that person", async () => {
    const asked: string[] = [];
    const trusted = repositoryAuthorTrust("example/repo", {
      readPermission: async (_repo, login) => {
        asked.push(login);
        return "admin";
      },
      permissionStore: null,
    });
    // GitHub lists the app `alice` and the person `alice` under one login.
    expect(await trusted("alice", "NONE", "alice", "User")).toBe(true);
    expect(await trusted("alice", "NONE", "alice", "Bot")).toBeNull();
    // The person's kept permission is not the app's, and the other way round.
    expect(await trusted("alice", "NONE", "me", "User")).toBe(true);
    expect(await trusted("alice", "NONE", "me", "Bot")).toBeNull();
    expect(await trusted("bob", "NONE", "me", "Bot")).toBeNull();
    expect(await trusted("bob", "NONE", "me", "User")).toBe(true);
    // A person named like the signed-in app is measured, not taken for it.
    expect(await trusted("jig", "NONE", "jig[bot]", "User")).toBe(true);
    expect(asked).toEqual(["alice", "bob", "jig"]);
  });

  test("an app's own comment stays trusted, and only its own", async () => {
    const trusted = repositoryAuthorTrust("example/repo", {
      readPermission: async () => "none",
      permissionStore: null,
    });
    const by = (viewerDidAuthor: boolean) => ({
      author: { login: "jig", __typename: "Bot" },
      authorAssociation: "NONE",
      viewerDidAuthor,
    });
    const observed = await verifyGitHubComments(
      [by(true), by(false)],
      trusted,
      () => true,
      "jig",
    );
    expect(observed.map((c) => c.authorRepositoryWriter)).toEqual([true, null]);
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

test("beforeRequest runs before each permission request, its stop propagates, and its callback runs once the request ended", async () => {
  const events: string[] = [];
  const trusted = repositoryAuthorTrust("example/repo", {
    readPermission: async () => {
      events.push("sent");
      return "write";
    },
    beforeRequest: async () => {
      events.push("before");
      return () => events.push("after");
    },
  });
  expect(await trusted("writer", "COLLABORATOR")).toBe(true);
  // A cached answer asks again within the same read only once the held
  // answer expires; the hooks ran around the one request that was sent.
  expect(events).toEqual(["before", "sent", "after"]);
  // The next lookup for the same login is served by the held answer: no
  // request, and no hooks.
  expect(await trusted("writer", "COLLABORATOR")).toBe(true);
  expect(events).toEqual(["before", "sent", "after"]);
});

test("a beforeRequest error stops the lookup and propagates rather than reading as an unreadable permission", async () => {
  const events: string[] = [];
  const trusted = repositoryAuthorTrust("example/repo", {
    readPermission: async () => {
      events.push("sent");
      return "write";
    },
    beforeRequest: async () => {
      throw new Error("the floor is spent");
    },
  });
  await expect(trusted("writer", "COLLABORATOR")).rejects.toThrow(
    "the floor is spent",
  );
  expect(events).toEqual([]);
  // A stopped lookup is not held: once the spender allows again the same
  // login is read afresh, never memoized as refused.
  let refusals = 0;
  const retryEvents: string[] = [];
  const gated = repositoryAuthorTrust("example/repo", {
    readPermission: async () => {
      retryEvents.push("sent");
      return "write";
    },
    beforeRequest: async () => {
      if (refusals > 0) return () => retryEvents.push("after");
      refusals += 1;
      throw new Error("the floor is spent");
    },
  });
  await expect(gated("writer", "COLLABORATOR")).rejects.toThrow(
    "the floor is spent",
  );
  expect(await gated("writer", "COLLABORATOR")).toBe(true);
  expect(retryEvents).toEqual(["sent", "after"]);
});

test("a refused lookup does not poison the slot chain: later lookups still run", async () => {
  let refuse = true;
  const trusted = repositoryAuthorTrust("example/repo", {
    readPermission: async () => "write",
    beforeRequest: async () => {
      if (refuse) throw new Error("budget floor");
      return undefined;
    },
  });
  // Five logins cycle every one of the four slots through a refusal.
  for (const login of ["a", "b", "c", "d", "e"])
    await trusted(login, "COLLABORATOR").catch(() => undefined);
  refuse = false;
  expect(await trusted("late", "COLLABORATOR")).toBe(true);
});
