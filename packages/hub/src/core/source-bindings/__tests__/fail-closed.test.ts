import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../digest.ts";
import type { CallBounds } from "../git-ref-store.ts";
import { RegistryDeniedError } from "../git-ref-store.ts";
import { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import { createSourceBindings } from "../service.ts";
import {
  append,
  BRANCH,
  delegate,
  LOCATION,
  manualClock,
  REPO,
  REPO_PATH,
  recordText,
  refused,
  START_MS,
  seededStore,
  service,
  TRACKER,
} from "./fixtures.ts";

const README = { "README.md": "Source bindings.\n" };

/** A registry whose record for `REPO` went through `versions`, one commit each. */
async function withHistory(versions: string[]): Promise<MemoryGitRefStore> {
  const store = await seededStore();
  for (const text of versions) await append(store, { [REPO_PATH]: text });
  return store;
}

/** Version 2 of `REPO`'s record, linked to `first` unless `overrides` say otherwise. */
async function next(
  first: string,
  overrides: Parameters<typeof recordText>[0],
): Promise<string> {
  return recordText({ priorDigest: await sha256Hex(first), ...overrides });
}

describe("missing history and denied lookups fail closed (403 authority-unverified)", () => {
  test("an unreadable commit in the chain is missing history", async () => {
    const store = await withHistory([recordText()]);
    const root = (
      await store.readCommit((await store.readRef(BRANCH)) as string)
    ).parents[0] as string;
    store.makeUnreadable(root);
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("history-unreadable"),
    );
  });

  test("a denied lookup of the subject's record proves nothing", async () => {
    const store = await seededStore();
    store.deny(REPO_PATH);
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("registry-denied"),
    );
  });

  test("a denied registry proves nothing, whatever the adapter throws", async () => {
    const store = await seededStore();
    for (const [failing, reason] of [
      [
        delegate(store, {
          readRef: () => Promise.reject(new RegistryDeniedError("not found")),
        }),
        "registry-denied",
      ],
      [
        delegate(store, {
          protection: () => Promise.reject(new Error("connection reset")),
        }),
        "registry-unreadable",
      ],
      [
        delegate(store, {
          readRef: () => Promise.resolve("not-an-object-id"),
        }),
        "malformed",
      ],
    ] as const)
      expect(await service(failing).verify(REPO)).toMatchObject(
        refused(reason),
      );
  });

  test("a missing registry branch proves nothing", async () => {
    expect(await service(new MemoryGitRefStore()).verify(REPO)).toMatchObject(
      refused("registry-branch-missing"),
    );
  });

  test("an unprotected registry proves nothing: both protections are required", async () => {
    for (const flags of [
      { nonFastForwardBlocked: false },
      { deletionBlocked: false },
    ]) {
      const store = await seededStore();
      store.setProtection(BRANCH, flags);
      expect(await service(store).verify(REPO)).toMatchObject(
        refused("registry-unprotected"),
      );
      expect(
        await service(store).activate(REPO, {
          instanceId: "hub-a",
          unresolvedSends: 0,
        }),
      ).toMatchObject(refused("registry-unprotected"));
    }
  });

  test("a transient read failure is retried once, and fails closed the second time", async () => {
    const store = await withHistory([recordText()]);
    store.failNextReads(1);
    expect(await service(store).verify(REPO)).toMatchObject({
      mode: "managed",
    });
    store.failNextReads(2);
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("registry-unavailable"),
    );
  });

  test("the pass deadline bounds a verification", async () => {
    const store = await withHistory([recordText()]);
    const clock = manualClock();
    const slow = delegate(store, {
      readFile: (oid, path) => {
        clock.advance(3_000);
        return store.readFile(oid, path);
      },
    });
    expect(await service(slow, clock).verify(REPO)).toMatchObject(
      refused("deadline"),
    );
    expect(await service(store, clock).verify(REPO)).toMatchObject({
      mode: "managed",
    });
  });

  test("a single slow read is refused at the per-read deadline even within the pass budget", async () => {
    const store = await withHistory([recordText()]);
    const clock = manualClock();
    const slowRead = delegate(store, {
      readRef: (branch) => {
        clock.advance(5_001);
        return store.readRef(branch);
      },
    });
    expect(await service(slowRead, clock).verify(REPO)).toMatchObject(
      refused("deadline-passed"),
    );
  });

  test("a timed-out non-denial failure classifies as deadline-passed, while a denial stays registry-denied", async () => {
    const store = await withHistory([recordText()]);
    const clock = manualClock();
    const timedOutFailure = delegate(store, {
      readRef: () => {
        clock.advance(5_001);
        return Promise.reject(new Error("timed out"));
      },
    });
    expect(await service(timedOutFailure, clock).verify(REPO)).toMatchObject(
      refused("deadline-passed"),
    );
    const slowDenial = delegate(store, {
      readRef: () => {
        clock.advance(5_001);
        return Promise.reject(new RegistryDeniedError("forbidden"));
      },
    });
    expect(await service(slowDenial, clock).verify(REPO)).toMatchObject(
      refused("registry-denied"),
    );
  });

  test("an explicit larger pass deadline still enforces the per-read deadline unless overridden", async () => {
    const store = await withHistory([recordText()]);
    const clock = manualClock();
    const slowRead = delegate(store, {
      readRef: (branch) => {
        clock.advance(5_001);
        return store.readRef(branch);
      },
    });
    const bindings = createSourceBindings({
      store: slowRead,
      location: LOCATION,
      nowMs: clock.nowMs,
      deadlineMs: 60_000,
    });
    expect(await bindings.verify(REPO)).toMatchObject(
      refused("deadline-passed"),
    );
  });

  test("a stopped verification reads nothing after the read it was in", async () => {
    const store = await withHistory([recordText()]);
    const stop = new AbortController();
    let reads = 0;
    const stopping = delegate(store, {
      readRef: (branch) => {
        reads += 1;
        stop.abort();
        return store.readRef(branch);
      },
      readCommit: (oid) => {
        reads += 1;
        return store.readCommit(oid);
      },
    });
    expect(await service(stopping).verify(REPO, stop.signal)).toMatchObject(
      refused("stopped"),
    );
    expect(reads).toBe(1);
  });

  test("a stop ends a verification whose read never settles", async () => {
    const store = await withHistory([recordText()]);
    const stop = new AbortController();
    const hung = delegate(store, {
      readRef: () => {
        queueMicrotask(() => stop.abort());
        return Promise.withResolvers<never>().promise;
      },
    });
    expect(await service(hung).verify(REPO, stop.signal)).toMatchObject(
      refused("stopped"),
    );
  });

  test("a read that stops the pass and throws at once leaves no unhandled rejection", async () => {
    const store = await withHistory([recordText()]);
    const stop = new AbortController();
    const throwing = delegate(store, {
      readRef: () => {
        stop.abort();
        throw new Error("the store closed");
      },
    });
    let unhandled = 0;
    const count = () => {
      unhandled += 1;
    };
    process.on("unhandledRejection", count);
    try {
      expect(await service(throwing).verify(REPO, stop.signal)).toMatchObject(
        refused("stopped"),
      );
      await Bun.sleep(5);
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", count);
    }
  });

  test("the port gets the pass's stop and remaining time, and a read that honors the stop ends", async () => {
    const store = await withHistory([recordText()]);
    const clock = manualClock();
    const stop = new AbortController();
    let seen: CallBounds | undefined;
    const bounded = delegate(store, {
      readRef: (branch, bounds) => {
        seen = bounds;
        return store.readRef(branch, bounds);
      },
    });
    expect(
      await service(bounded, clock).verify(REPO, stop.signal),
    ).toMatchObject({ mode: "managed" });
    expect(seen?.signal).toBe(stop.signal);
    expect(seen?.timeoutMs).toBe(5_000);
  });

  test.each([true, false])(
    "an aborted ref update (landed: %s) is read back without a retry",
    async (lands) => {
      const store = await seededStore();
      const stop = new AbortController();
      const head = await store.readRef(BRANCH);
      const reads: (AbortSignal | undefined)[] = [];
      let updates = 0;
      const interrupted = delegate(store, {
        readRef: (branch, bounds) => {
          reads.push(bounds?.signal);
          return store.readRef(branch, bounds);
        },
        updateRef: async (branch, next, expected, bounds) => {
          updates += 1;
          if (lands) await store.updateRef(branch, next, expected, bounds);
          if (bounds?.signal === undefined) return "conflict";
          const stopped = Promise.withResolvers<never>();
          bounds.signal.addEventListener(
            "abort",
            () => stopped.reject(bounds.signal?.reason),
            { once: true },
          );
          stop.abort(new RegistryDeniedError("the caller stopped waiting"));
          return stopped.promise;
        },
      });
      const answer = await service(interrupted).activate(
        REPO,
        {
          instanceId: "hub-a",
          unresolvedSends: 0,
        },
        stop.signal,
      );
      expect(answer).toMatchObject(
        lands
          ? { mode: "managed", authorityGeneration: 1 }
          : refused("stopped"),
      );
      expect(updates).toBe(1);
      expect(reads).toEqual([stop.signal, undefined]);
      expect((await store.readRef(BRANCH)) !== head).toBe(lands);
    },
  );

  test("a repository that transferred from another namespace cannot prove absence here", async () => {
    const store = await seededStore();
    store.markRepositoryTransferred(REPO);
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("transfer-history-unverified"),
    );
  });

  test("a pass of a dozen reads at 500 ms each verifies within its pass deadline", async () => {
    const first = recordText();
    const second = await next(first, {
      authorityGeneration: 2,
      updatedAtMs: START_MS + 1,
    });
    const store = await withHistory([first, second]);
    const clock = manualClock();
    let reads = 0;
    const metered = delegate(store, {
      protection: (branch) => {
        reads += 1;
        clock.advance(500);
        return store.protection(branch);
      },
      readRef: (branch) => {
        reads += 1;
        clock.advance(500);
        return store.readRef(branch);
      },
      readCommit: (oid) => {
        reads += 1;
        clock.advance(500);
        return store.readCommit(oid);
      },
      readFile: (oid, path) => {
        reads += 1;
        clock.advance(500);
        return store.readFile(oid, path);
      },
    });
    expect(await service(metered, clock).verify(REPO)).toMatchObject({
      mode: "managed",
      authorityGeneration: 2,
    });
    expect(reads).toBeGreaterThanOrEqual(12);
  });

  test("a verified binding is dated at the start of its pass, not its last read", async () => {
    const store = await withHistory([recordText()]);
    const clock = manualClock();
    const metered = delegate(store, {
      protection: (branch) => {
        clock.advance(500);
        return store.protection(branch);
      },
      readRef: (branch) => {
        clock.advance(500);
        return store.readRef(branch);
      },
      readCommit: (oid) => {
        clock.advance(500);
        return store.readCommit(oid);
      },
      readFile: (oid, path) => {
        clock.advance(500);
        return store.readFile(oid, path);
      },
    });
    expect(await service(metered, clock).verify(REPO)).toMatchObject({
      mode: "managed",
      verifiedAtMs: START_MS,
    });
    expect(clock.nowMs()).toBeGreaterThan(START_MS);
  });
});

describe("disputed history fails closed (403 authority-unverified)", () => {
  test("a corrupt record", async () => {
    const valid = recordText();
    for (const text of [
      "not json\n",
      `${JSON.stringify({ ...JSON.parse(valid), extra: true })}\n`,
      recordText({ pinnedInstanceId: null }),
      recordText({ mode: "unmanaged" }),
      recordText({ authorityGeneration: 2 ** 53 }),
      recordText({ authorityGeneration: -1 }),
      `${JSON.stringify(JSON.parse(valid), null, 2)}\n`,
      valid.trimEnd(),
    ])
      expect(
        await service(await withHistory([text])).verify(REPO),
      ).toMatchObject(refused("record-corrupt"));
  });

  test("a deleted record", async () => {
    const store = await withHistory([recordText()]);
    const head = (await store.readRef(BRANCH)) as string;
    const dropped = await store.forgeCommit({ parents: [head], files: README });
    await store.updateRef(BRANCH, dropped, head);
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("history-disputed"),
    );
  });

  test("a broken prior-digest chain, and a first version that claims a predecessor", async () => {
    const first = recordText();
    for (const versions of [
      [
        first,
        recordText({ priorDigest: "0".repeat(64), updatedAtMs: START_MS + 1 }),
      ],
      [recordText({ priorDigest: await sha256Hex("earlier\n") })],
    ])
      expect(
        await service(await withHistory(versions)).verify(REPO),
      ).toMatchObject(refused("history-disputed"));
  });

  test("a lower generation, a pin or mode change without a higher one, a removal without a drain, a time that goes back", async () => {
    const first = recordText({
      authorityGeneration: 2,
      updatedAtMs: START_MS + 10,
    });
    for (const second of [
      await next(first, { authorityGeneration: 1, updatedAtMs: START_MS + 10 }),
      await next(first, {
        authorityGeneration: 2,
        pinnedInstanceId: "hub-b",
        updatedAtMs: START_MS + 10,
      }),
      await next(first, {
        authorityGeneration: 2,
        mode: "unmanaged",
        pinnedInstanceId: null,
        updatedAtMs: START_MS + 10,
        drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS + 10 },
      }),
      await next(first, {
        authorityGeneration: 3,
        mode: "unmanaged",
        pinnedInstanceId: null,
        updatedAtMs: START_MS + 10,
      }),
      await next(first, { authorityGeneration: 2, updatedAtMs: START_MS }),
    ])
      expect(
        await service(await withHistory([first, second])).verify(REPO),
      ).toMatchObject(refused("history-disputed"));
  });

  test("a well-linked history verifies", async () => {
    const first = recordText();
    const second = await next(first, {
      authorityGeneration: 2,
      pinnedInstanceId: "hub-b",
      updatedAtMs: START_MS + 1,
    });
    expect(
      await service(await withHistory([first, second])).verify(REPO),
    ).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 2,
    });
  });

  test("a force-rewritten branch no longer descends from the head this service verified", async () => {
    const store = await seededStore();
    const root = (await store.readRef(BRANCH)) as string;
    await append(store, { [REPO_PATH]: recordText() });
    const bindings = service(store);
    expect(await bindings.verify(REPO)).toMatchObject({ mode: "managed" });
    store.forceRewrite(BRANCH, root);
    expect(await bindings.verify(REPO)).toMatchObject(
      refused("history-rewritten"),
    );
  });

  test("a rewritten chain whose digests no longer link is disputed for a fresh reader", async () => {
    const first = recordText();
    const second = await next(first, {
      authorityGeneration: 2,
      updatedAtMs: START_MS + 1,
    });
    const store = await withHistory([first, second]);
    const forgedRoot = await store.forgeCommit({
      parents: [],
      files: {
        ...README,
        [REPO_PATH]: recordText({ pinnedInstanceId: "hub-c" }),
      },
    });
    const forgedHead = await store.forgeCommit({
      parents: [forgedRoot],
      files: { ...README, [REPO_PATH]: second },
    });
    store.forceRewrite(BRANCH, forgedHead);
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("history-disputed"),
    );
  });

  test("an invalid key cannot escape its directory", async () => {
    const store = await seededStore();
    for (const repoId of ["../1001", "a/b", "", "a\u0000b", "x".repeat(300)])
      expect(await service(store).verify({ ...REPO, repoId })).toMatchObject(
        refused("invalid-subject"),
      );
    expect(
      await service(store).verify({ ...REPO, ownerId: "a/b" }),
    ).toMatchObject(refused("invalid-subject"));
  });

  test("a subject outside the registry's namespace is refused, never proven unmanaged by absence", async () => {
    const store = await seededStore();
    for (const subject of [
      { ...REPO, forgeId: "forge-2" },
      { ...REPO, ownerId: "owner-2" },
      { ...TRACKER, trackerInstanceId: "tracker-9" },
    ]) {
      expect(await service(store).verify(subject)).toMatchObject(
        refused("outside-registry"),
      );
      expect(
        await service(store).activate(subject, {
          instanceId: "hub-a",
          unresolvedSends: 0,
        }),
      ).toMatchObject(refused("outside-registry"));
    }
  });
});

describe("transfer and removal", () => {
  async function managed() {
    const store = await seededStore();
    const bindings = service(store);
    await bindings.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
    return { store, bindings };
  }
  const TRANSFER = {
    fromInstanceId: "hub-a",
    toInstanceId: "hub-b",
    expectedGeneration: 1,
    drained: true,
    unresolvedSends: 0,
  };

  test("a transfer during an unresolved send is refused (403)", async () => {
    const { bindings } = await managed();
    expect(
      await bindings.transfer(REPO, { ...TRANSFER, unresolvedSends: 1 }),
    ).toMatchObject(refused("unresolved-send"));
    expect(await bindings.verify(REPO)).toMatchObject({
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });
  });

  test("a transfer that is not drained, or not from the bound instance, is refused (403)", async () => {
    const { bindings } = await managed();
    for (const [input, reason] of [
      [{ ...TRANSFER, drained: false }, "not-drained"],
      [{ ...TRANSFER, fromInstanceId: "hub-c" }, "not-bound"],
    ] as const)
      expect(await bindings.transfer(REPO, input)).toMatchObject(
        refused(reason),
      );
  });

  test("a transfer with a stale expected generation is refused (409)", async () => {
    const { bindings } = await managed();
    expect(
      await bindings.transfer(REPO, { ...TRANSFER, expectedGeneration: 0 }),
    ).toMatchObject(refused("generation-mismatch", 409));
  });

  test("a transfer of an unmanaged subject is refused", async () => {
    const bindings = service(await seededStore());
    expect(await bindings.transfer(REPO, TRANSFER)).toMatchObject(
      refused("not-bound"),
    );
  });

  test("a drained transfer moves the binding to the new instance at the next generation", async () => {
    const { bindings } = await managed();
    expect(await bindings.transfer(REPO, TRANSFER)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 2,
    });
  });

  test("a removal without a drained removal is refused (403)", async () => {
    const { bindings } = await managed();
    expect(
      await bindings.remove(REPO, {
        instanceId: "hub-a",
        expectedGeneration: 1,
        drainedRemoval: null,
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("removal-not-drained"));
  });

  test("a removal always advances the generation, so a same-generation removal cannot be written", async () => {
    const { store, bindings } = await managed();
    expect(
      await bindings.remove(REPO, {
        instanceId: "hub-a",
        expectedGeneration: 2,
        drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS },
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("generation-mismatch", 409));
    expect(
      await bindings.remove(REPO, {
        instanceId: "hub-a",
        expectedGeneration: 1,
        drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS },
        unresolvedSends: 0,
      }),
    ).toMatchObject({ mode: "unmanaged", authorityGeneration: 2 });
    const head = (await store.readRef(BRANCH)) as string;
    expect(await store.readFile(head, REPO_PATH)).toContain(
      '"authorityGeneration":2',
    );
  });
});
