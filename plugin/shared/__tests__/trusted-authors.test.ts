import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diskPermissionStore,
  PERMISSION_TTL_MS,
  type PermissionStore,
} from "../permission-cache.ts";
import {
  namesNoUser,
  isTrustedAuthor,
  readGitHubRepositoryPermission,
  repositoryAuthorTrust,
  verifyGitHubComments,
  verifyGitHubListing,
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

describe("repository permission reuse", () => {
  const env = { GH_TOKEN: "token-a" };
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
  function counted(answer: () => string | null) {
    const asked: string[] = [];
    return {
      asked,
      readPermission: async (repo: string, login: string) => {
        asked.push(`${repo}:${login}`);
        return answer();
      },
    };
  }

  afterEach(() => {
    setSystemTime();
  });

  test("an app's bot login is no writer and is never looked up", async () => {
    const reader = counted(() => "write");
    const trusted = repositoryAuthorTrust("example/repo", {
      env,
      permissionStore: memoryStore(),
      readPermission: reader.readPermission,
    });
    expect(await trusted("dependabot[bot]", "NONE")).toBe(false);
    expect(await trusted("Review-App[BOT]", "MEMBER")).toBe(false);
    expect(reader.asked).toEqual([]);
  });

  test("the signed-in bot is still trusted as itself", async () => {
    const reader = counted(() => "none");
    const trusted = repositoryAuthorTrust("example/repo", {
      env,
      permissionStore: memoryStore(),
      readPermission: reader.readPermission,
    });
    expect(await trusted("jig-app[bot]", "NONE", "Jig-App[bot]")).toBe(true);
    expect(reader.asked).toEqual([]);
  });

  test("a bot login is never sent to the collaborators endpoint", async () => {
    expect(
      await readGitHubRepositoryPermission("example/repo", "some-app[bot]", {
        env: { PATH: "" },
      }),
    ).toBe("none");
  });

  test("separate reads of one repository reuse the permission they found", async () => {
    const reader = counted(() => "write");
    const store = memoryStore();
    for (let read = 0; read < 3; read++) {
      const trusted = repositoryAuthorTrust("example/repo", {
        env,
        permissionStore: store,
        readPermission: reader.readPermission,
      });
      expect(await trusted("Writer", "COLLABORATOR")).toBe(true);
      expect(await trusted("writer", "COLLABORATOR")).toBe(true);
    }
    expect(reader.asked).toEqual(["example/repo:Writer"]);
  });

  test("listings verified one after another share the answers", async () => {
    const reader = counted(() => "read");
    const store = memoryStore();
    const listing = [
      { user: { login: "reader" }, author_association: "MEMBER" },
    ];
    for (let read = 0; read < 2; read++) {
      expect(
        await verifyGitHubListing("example/repo", listing, null, {
          env,
          permissionStore: store,
          readPermission: reader.readPermission,
        }),
      ).toEqual([{ ...listing[0], authorRepositoryWriter: false }]);
    }
    expect(reader.asked).toHaveLength(1);
  });

  test("a kept permission expires, so a change is seen within the bound", async () => {
    let answer = "write";
    const reader = counted(() => answer);
    const store = memoryStore();
    const read = () =>
      repositoryAuthorTrust("example/repo", {
        env,
        permissionStore: store,
        readPermission: reader.readPermission,
      })("writer", "COLLABORATOR");
    const start = Date.parse("2026-12-08T10:00:00.000Z");
    setSystemTime(start);
    expect(await read()).toBe(true);
    answer = "read";
    setSystemTime(start + PERMISSION_TTL_MS - 1000);
    expect(await read()).toBe(true);
    setSystemTime(start + PERMISSION_TTL_MS);
    expect(await read()).toBe(false);
    expect(reader.asked).toHaveLength(2);
  });

  test("an unreadable permission is never kept, nor trusted", async () => {
    let answer: string | null = null;
    const reader = counted(() => answer);
    const store = memoryStore();
    const read = () =>
      repositoryAuthorTrust("example/repo", {
        env,
        permissionStore: store,
        readPermission: reader.readPermission,
      })("writer", "COLLABORATOR");
    expect(await read()).toBeNull();
    expect(store.entries.size).toBe(0);
    answer = "write";
    expect(await read()).toBe(true);
    expect(reader.asked).toHaveLength(2);
  });

  test("answers are kept apart per repository and per credential", async () => {
    const reader = counted(() => "admin");
    const store = memoryStore();
    const read = (repo: string, token: string) =>
      repositoryAuthorTrust(repo, {
        env: { GH_TOKEN: token },
        permissionStore: store,
        readPermission: reader.readPermission,
      })("writer", "NONE");
    await read("example/repo", "token-a");
    await read("Example/Repo", "token-a");
    await read("example/other", "token-a");
    await read("example/repo", "token-b");
    expect(reader.asked).toEqual([
      "example/repo:writer",
      "example/other:writer",
      "example/repo:writer",
    ]);
  });

  test("a malformed kept answer is read again", async () => {
    const reader = counted(() => "write");
    const store = memoryStore();
    const read = () =>
      repositoryAuthorTrust("example/repo", {
        env,
        permissionStore: store,
        readPermission: reader.readPermission,
      })("writer", "NONE");
    expect(await read()).toBe(true);
    for (const key of store.entries.keys())
      store.entries.set(key, { v: 1, permission: "write", at: "soon" });
    expect(await read()).toBe(true);
    expect(reader.asked).toHaveLength(2);
  });

  test("the kept answers survive the process, in an owner-only directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "permission-cache-"));
    try {
      const reader = counted(() => "maintain");
      for (let read = 0; read < 2; read++) {
        const trusted = repositoryAuthorTrust("example/repo", {
          env,
          permissionStore: diskPermissionStore(() => dir),
          readPermission: reader.readPermission,
        });
        expect(await trusted("maintainer", "MEMBER")).toBe(true);
      }
      expect(reader.asked).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
