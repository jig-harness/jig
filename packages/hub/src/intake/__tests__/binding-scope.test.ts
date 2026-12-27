import { describe, expect, test } from "bun:test";
import type {
  UnmanagedProof,
  VerifiedBinding,
} from "../../core/source-bindings/binding.ts";
import {
  authorityUnverified,
  type Refusal,
} from "../../core/source-bindings/refusals.ts";
import type {
  RepositorySubject,
  SourceSubject,
} from "../../core/source-bindings/subjects.ts";
import { createBindingScope } from "../scope.ts";

const REPO: RepositorySubject = {
  kind: "repository",
  forgeId: "github.com",
  ownerId: "9001",
  repoId: "1001",
};

const START_MS = 1_700_000_000_000;
const FOR_MS = 60_000;

const managed = (
  generation = 1,
  verifiedAtMs = START_MS,
  instanceId = "hub-a",
): VerifiedBinding => ({
  subject: REPO,
  mode: "managed",
  pinnedInstanceId: instanceId,
  authorityGeneration: generation,
  head: "a".repeat(40),
  verifiedAtMs,
  record: {
    schemaVersion: 1,
    mode: "managed",
    pinnedInstanceId: instanceId,
    authorityGeneration: generation,
    updatedAtMs: verifiedAtMs,
    priorDigest: null,
  },
});

const unmanaged = (
  generation = 2,
  verifiedAtMs = START_MS,
  proof: UnmanagedProof = "explicit-record",
): VerifiedBinding => ({
  subject: REPO,
  mode: "unmanaged",
  proof,
  authorityGeneration: generation,
  head: "b".repeat(40),
  verifiedAtMs,
});

function scopeWith(
  background: () => Promise<VerifiedBinding | Refusal>,
  priority: () => Promise<VerifiedBinding | Refusal>,
  nowMs: () => number,
) {
  const covers = (subject: SourceSubject) =>
    subject.kind === "repository" && subject.repoId === REPO.repoId;
  return createBindingScope({
    registries: [{ covers, verify: background }],
    priorityRegistries: [{ covers, verify: priority }],
    instanceId: "hub-a",
    reuse: { forMs: FOR_MS, nowMs },
  });
}

describe("createBindingScope validity on slow passes and refusals", () => {
  test("a single slow pass does not take away authority verified a moment ago and still within its stated validity", async () => {
    let nowMs = START_MS;
    const slow = Promise.withResolvers<VerifiedBinding | Refusal>();
    const scope = scopeWith(
      () => slow.promise,
      async () => managed(1, nowMs),
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toEqual({
      kind: "served",
      authorityGeneration: 1,
      bindings: "registry",
    });

    // Background pass times out 14 s later, while the priority verification is
    // still well within the 60 s validity window.
    nowMs += 14_000;
    slow.resolve(
      authorityUnverified(
        "deadline-passed: the registry did not answer within the 15000 ms deadline",
      ),
    );
    expect(await background).toEqual({
      kind: "served",
      authorityGeneration: 1,
      bindings: "registry",
    });
  });

  test("evidence that is too old ends authority at once even on a slow pass", async () => {
    let nowMs = START_MS;
    const slow = Promise.withResolvers<VerifiedBinding | Refusal>();
    const scope = scopeWith(
      () => slow.promise,
      async () => managed(1, nowMs),
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({ kind: "served" });

    // Advance past the 60 s validity of the priority verification.
    nowMs += FOR_MS;
    slow.resolve(
      authorityUnverified(
        "deadline-passed: the registry did not answer within the 15000 ms deadline",
      ),
    );
    expect(await background).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("deadline-passed"),
    });
  });

  test("a real refusal ends cached authority at once even within the validity window", async () => {
    let nowMs = START_MS;
    const overlapping = Promise.withResolvers<VerifiedBinding | Refusal>();
    let priorityCalls = 0;
    const scope = scopeWith(
      () => overlapping.promise,
      async () => {
        priorityCalls += 1;
        return priorityCalls === 1
          ? managed(1, nowMs)
          : authorityUnverified(
              "registry-unprotected: branch main must block both non-fast-forward updates and deletion",
            );
      },
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({ kind: "served" });

    nowMs += 1_000;
    overlapping.resolve(
      authorityUnverified(
        "registry-unprotected: branch main must block both non-fast-forward updates and deletion",
      ),
    );
    expect(await background).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });
    // Cached authority was cleared immediately, so the next check asks again.
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });
    expect(priorityCalls).toBe(2);
  });

  test("a changed or withdrawn binding ends cached authority at once", async () => {
    let nowMs = START_MS;
    const overlapping = Promise.withResolvers<VerifiedBinding | Refusal>();
    let priorityCalls = 0;
    const scope = scopeWith(
      () => overlapping.promise,
      async () => {
        priorityCalls += 1;
        return priorityCalls === 1 ? managed(1, nowMs) : unmanaged(2, nowMs);
      },
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({ kind: "served" });

    nowMs += 1_000;
    overlapping.resolve(unmanaged(2, nowMs));
    expect(await background).toEqual({
      kind: "outside",
      bindings: "registry",
    });
    // Cached served authority was dropped immediately, not served for the remaining 58 s.
    expect(await scope.check(REPO, true)).toEqual({
      kind: "outside",
      bindings: "registry",
    });
    expect(priorityCalls).toBe(2);
  });

  test("a caller joining an in-flight pass does not stretch validity past the pass start time", async () => {
    let nowMs = START_MS;
    const first = Promise.withResolvers<VerifiedBinding | Refusal>();
    let calls = 0;
    const scope = scopeWith(
      async () => {
        calls += 1;
        return calls === 1 ? await first.promise : unmanaged(2, nowMs);
      },
      async () => managed(1, nowMs),
      () => nowMs,
    );

    const firstCaller = scope.check(REPO, false);
    nowMs += 10_000;
    const secondCaller = scope.check(REPO, false);
    first.resolve(managed(1, START_MS));
    expect(await firstCaller).toMatchObject({ kind: "served" });
    expect(await secondCaller).toMatchObject({ kind: "served" });

    // 60 s after the pass started (only 50 s after secondCaller joined), it must expire.
    nowMs = START_MS + FOR_MS;
    expect(await scope.check(REPO, false)).toEqual({
      kind: "outside",
      bindings: "registry",
    });
    expect(calls).toBe(2);
  });

  test("an overlapping pass that sees a newer generation supersedes the cached generation", async () => {
    let nowMs = START_MS;
    const overlapping = Promise.withResolvers<VerifiedBinding | Refusal>();
    const scope = scopeWith(
      () => overlapping.promise,
      async () => managed(1, nowMs),
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "served",
      authorityGeneration: 1,
    });

    nowMs += 1_000;
    overlapping.resolve(managed(2, nowMs));
    expect(await background).toMatchObject({
      kind: "served",
      authorityGeneration: 2,
    });
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "served",
      authorityGeneration: 2,
    });
  });

  test("an older slow pass returning served cannot override a newer withdrawal", async () => {
    let nowMs = START_MS;
    const staleServed = Promise.withResolvers<VerifiedBinding | Refusal>();
    const scope = scopeWith(
      () => staleServed.promise,
      async () => unmanaged(2, nowMs),
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toEqual({
      kind: "outside",
      bindings: "registry",
    });

    nowMs += 1_000;
    staleServed.resolve(managed(1, START_MS));
    expect(await background).toEqual({
      kind: "outside",
      bindings: "registry",
    });
  });

  test("an older slow pass returning a lower generation receives the newer cached generation", async () => {
    let nowMs = START_MS;
    const staleGen1 = Promise.withResolvers<VerifiedBinding | Refusal>();
    const scope = scopeWith(
      () => staleGen1.promise,
      async () => managed(2, nowMs),
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "served",
      authorityGeneration: 2,
    });

    nowMs += 1_000;
    staleGen1.resolve(managed(1, START_MS));
    expect(await background).toMatchObject({
      kind: "served",
      authorityGeneration: 2,
    });
  });

  test("an older in-flight served pass cannot restore authority after a newer real refusal", async () => {
    let nowMs = START_MS;
    const staleServed = Promise.withResolvers<VerifiedBinding | Refusal>();
    let priorityCalls = 0;
    const scope = scopeWith(
      () => staleServed.promise,
      async () => {
        priorityCalls += 1;
        return authorityUnverified(
          "registry-unprotected: branch main must block both non-fast-forward updates and deletion",
        );
      },
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });

    nowMs += 1_000;
    staleServed.resolve(managed(1, START_MS));
    expect(await background).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });
    // Authority was not restored to cache; the next check verifies fresh.
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });
    expect(priorityCalls).toBe(2);
  });

  test("a pass that itself takes at least the validity window fails closed instead of granting expired evidence", async () => {
    let nowMs = START_MS;
    const scope = scopeWith(
      async () => {
        nowMs += FOR_MS;
        return managed(1, START_MS);
      },
      async () => managed(1, nowMs),
      () => nowMs,
    );

    expect(await scope.check(REPO, false)).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("deadline-passed"),
    });
  });

  test("an older served pass started in the same millisecond cannot restore authority after a later refusal", async () => {
    const nowMs = START_MS;
    const staleServed = Promise.withResolvers<VerifiedBinding | Refusal>();
    const scope = scopeWith(
      () => staleServed.promise,
      async () =>
        authorityUnverified(
          "registry-unprotected: branch main must block both non-fast-forward updates and deletion",
        ),
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    // Priority starts in the exact same millisecond as background.
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });

    staleServed.resolve(managed(1, START_MS));
    expect(await background).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });
  });

  test("an older served pass cannot restore authority after a withdrawal even once the 5 s outside cache expires", async () => {
    let nowMs = START_MS;
    const staleServed = Promise.withResolvers<VerifiedBinding | Refusal>();
    let priorityCalls = 0;
    const scope = scopeWith(
      () => staleServed.promise,
      async () => {
        priorityCalls += 1;
        return priorityCalls === 1
          ? authorityUnverified(
              "registry-unprotected: branch main must block both non-fast-forward updates and deletion",
            )
          : unmanaged(2, nowMs);
      },
      () => nowMs,
    );

    const background = scope.check(REPO, false);
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("registry-unprotected"),
    });
    nowMs += 1_000;
    expect(await scope.check(REPO, true)).toEqual({
      kind: "outside",
      bindings: "registry",
    });

    // Advance past the 5 s OUTSIDE_REUSE_MS cache window, still within forMs.
    nowMs += 6_000;
    staleServed.resolve(managed(1, START_MS));
    expect(await background).toEqual({
      kind: "outside",
      bindings: "registry",
    });
    // Authority was not restored to cache; the next check verifies fresh.
    expect(await scope.check(REPO, true)).toEqual({
      kind: "outside",
      bindings: "registry",
    });
    expect(priorityCalls).toBe(3);
  });
});

describe("createBindingScope acceptance of a newly bound source", () => {
  test("a source bound a moment after a check found it outside is served by a check just over 5 s later", async () => {
    let nowMs = START_MS;
    let bound = false;
    let asked = 0;
    const registry = async (): Promise<VerifiedBinding | Refusal> => {
      asked += 1;
      return bound
        ? managed(1, nowMs)
        : unmanaged(1, nowMs, "verified-absence");
    };
    const scope = scopeWith(registry, registry, () => nowMs);

    expect(await scope.check(REPO)).toEqual({
      kind: "outside",
      bindings: "registry",
    });

    // The registry binds the source to this Hub right after that answer.
    bound = true;
    // The README promises an outside answer is reused for five seconds only.
    nowMs += 5_001;
    expect(await scope.check(REPO)).toEqual({
      kind: "served",
      authorityGeneration: 1,
      bindings: "registry",
    });
    expect(asked).toBe(2);
  });
});
