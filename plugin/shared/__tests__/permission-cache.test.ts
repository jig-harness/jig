import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diskPermissionStore,
  PERMISSION_TTL_MS,
  type PermissionStore,
} from "../../../packages/harness/src/shared/permission-cache.ts";
import {
  readGitHubRepositoryPermission,
  repositoryAuthorTrust,
  verifyGitHubListing,
} from "../../../packages/harness/src/shared/trusted-authors.ts";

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

/** A permission reader that records each lookup it is asked for. */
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

function trustWith(
  reader: ReturnType<typeof counted>,
  store: PermissionStore,
  repo = "example/repo",
  token = "token-a",
) {
  return repositoryAuthorTrust(repo, {
    env: { GH_TOKEN: token },
    permissionStore: store,
    readPermission: reader.readPermission,
  });
}

afterEach(() => {
  setSystemTime();
});

describe("an app's bot login", () => {
  test("has an unreadable permission and is never looked up", async () => {
    const reader = counted(() => "write");
    const trusted = trustWith(reader, memoryStore());
    expect(await trusted("dependabot[bot]", "NONE")).toBeNull();
    expect(await trusted("Review-App[BOT]", "MEMBER")).toBeNull();
    expect(reader.asked).toEqual([]);
  });

  test("is still trusted as the signed-in account", async () => {
    const reader = counted(() => "none");
    const trusted = trustWith(reader, memoryStore());
    expect(await trusted("jig-app[bot]", "NONE", "Jig-App[bot]")).toBe(true);
    expect(reader.asked).toEqual([]);
  });

  test("is never sent to the collaborators endpoint", async () => {
    expect(
      await readGitHubRepositoryPermission("example/repo", "some-app[bot]", {
        env: { PATH: "" },
      }),
    ).toBeNull();
  });
});

describe("a permission kept between reads", () => {
  test("is reused by separate reads of one repository", async () => {
    const reader = counted(() => "write");
    const store = memoryStore();
    for (let read = 0; read < 3; read++) {
      const trusted = trustWith(reader, store);
      expect(await trusted("Writer", "COLLABORATOR")).toBe(true);
      expect(await trusted("writer", "COLLABORATOR")).toBe(true);
    }
    expect(reader.asked).toEqual(["example/repo:Writer"]);
  });

  test("is shared by listings verified one after another", async () => {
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

  test("is reused through the forge cache directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "permission-cache-"));
    try {
      const reader = counted(() => "maintain");
      for (let read = 0; read < 2; read++) {
        const trusted = trustWith(
          reader,
          diskPermissionStore(() => dir),
        );
        expect(await trusted("maintainer", "MEMBER")).toBe(true);
      }
      expect(reader.asked).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a kept permission's bounds", () => {
  test("it expires, so a change is seen within the bound", async () => {
    let answer = "write";
    const reader = counted(() => answer);
    const store = memoryStore();
    const read = () => trustWith(reader, store)("writer", "COLLABORATOR");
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

  test("one trust instance asks again once its answer expires", async () => {
    let answer = "write";
    const reader = counted(() => answer);
    const trusted = trustWith(reader, memoryStore());
    const start = Date.parse("2026-12-08T10:00:00.000Z");
    setSystemTime(start);
    expect(await trusted("writer", "COLLABORATOR")).toBe(true);
    answer = "read";
    setSystemTime(start + PERMISSION_TTL_MS - 1000);
    expect(await trusted("writer", "COLLABORATOR")).toBe(true);
    setSystemTime(start + PERMISSION_TTL_MS);
    expect(await trusted("writer", "COLLABORATOR")).toBe(false);
    expect(reader.asked).toHaveLength(2);
  });

  test("a reused answer keeps the age it was first read at", async () => {
    let answer = "write";
    const reader = counted(() => answer);
    const store = memoryStore();
    const start = Date.parse("2026-12-08T10:00:00.000Z");
    setSystemTime(start);
    await trustWith(reader, store)("writer", "COLLABORATOR");
    answer = "read";
    const later = trustWith(reader, store);
    setSystemTime(start + PERMISSION_TTL_MS - 1000);
    expect(await later("writer", "COLLABORATOR")).toBe(true);
    setSystemTime(start + PERMISSION_TTL_MS);
    expect(await later("writer", "COLLABORATOR")).toBe(false);
    expect(reader.asked).toHaveLength(2);
  });

  test("an unreadable permission is never kept, nor trusted", async () => {
    let answer: string | null = null;
    const reader = counted(() => answer);
    const store = memoryStore();
    const read = () => trustWith(reader, store)("writer", "COLLABORATOR");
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
      trustWith(reader, store, repo, token)("writer", "NONE");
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
    const read = () => trustWith(reader, store)("writer", "NONE");
    expect(await read()).toBe(true);
    for (const key of store.entries.keys())
      store.entries.set(key, { v: 1, key, permission: "write", at: "soon" });
    expect(await read()).toBe(true);
    expect(reader.asked).toHaveLength(2);
  });

  test("a placeholder repository keeps nothing", async () => {
    const reader = counted(() => "write");
    const store = memoryStore();
    await trustWith(reader, store, "{owner}/{repo}")("writer", "NONE");
    expect(store.entries.size).toBe(0);
  });
});
