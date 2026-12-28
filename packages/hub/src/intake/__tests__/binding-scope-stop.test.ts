import { describe, expect, test } from "bun:test";
import type { VerifiedBinding } from "../../core/source-bindings/binding.ts";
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
const managed = (generation = 1): VerifiedBinding => ({
  subject: REPO,
  mode: "managed",
  pinnedInstanceId: "hub-a",
  authorityGeneration: generation,
  head: "a".repeat(40),
  verifiedAtMs: START_MS,
  record: {
    schemaVersion: 1,
    mode: "managed",
    pinnedInstanceId: "hub-a",
    authorityGeneration: generation,
    updatedAtMs: START_MS,
    priorDigest: null,
  },
});
type V = VerifiedBinding | Refusal;
function scopeWith(
  bg: () => Promise<V>,
  pr: () => Promise<V>,
  nowMs: () => number,
) {
  const covers = (s: SourceSubject) => s.kind === "repository";
  return createBindingScope({
    registries: [{ covers, verify: bg }],
    priorityRegistries: [{ covers, verify: pr }],
    instanceId: "hub-a",
    reuse: { forMs: 60_000, nowMs },
  });
}

describe("createBindingScope ordering and stops", () => {
  test("a refusal settled after a pass started wins over that pass's served answer", async () => {
    let now = START_MS;
    const a = Promise.withResolvers<V>();
    const b = Promise.withResolvers<V>();
    const scope = scopeWith(
      () => a.promise,
      () => b.promise,
      () => now,
    );
    const older = scope.check(REPO, false); // refuses
    now += 100;
    const newer = scope.check(REPO, true); // started before the refusal came
    now += 100;
    a.resolve(authorityUnverified("registry-denied: removed collaborator"));
    expect((await older).kind).toBe("unavailable");
    now += 100;
    b.resolve(managed());
    expect((await newer).kind).not.toBe("served");
    expect((await scope.check(REPO, false)).kind).not.toBe("served");
  });

  test("a clock that jumps back does not erase the refusal barrier", async () => {
    let now = START_MS;
    const a = Promise.withResolvers<V>();
    const b = Promise.withResolvers<V>();
    const scope = scopeWith(
      () => a.promise,
      () => b.promise,
      () => now,
    );
    const older = scope.check(REPO, false); // serves, but answers last
    now += 100;
    const newer = scope.check(REPO, true); // refuses
    now += 100;
    b.resolve(authorityUnverified("registry-denied: removed collaborator"));
    expect((await newer).kind).toBe("unavailable");
    now -= 150; // jumps back, still after the older pass's start
    a.resolve(managed());
    expect((await older).kind).not.toBe("served");
  });

  test("a transport timeout on one lane does not erase a still valid answer of the other", async () => {
    let now = START_MS;
    const a = Promise.withResolvers<V>();
    let asked = 0;
    const scope = scopeWith(
      () => a.promise,
      async () => {
        asked += 1;
        return managed();
      },
      () => now,
    );
    const slow = scope.check(REPO, false);
    now += 1_000;
    expect((await scope.check(REPO, true)).kind).toBe("served");
    a.resolve(
      authorityUnverified(
        "registry-unavailable: reading x (unreachable: the deadline passed)",
      ),
    );
    await slow;
    // A third check inside the validity must reuse the valid answer.
    expect((await scope.check(REPO, true)).kind).toBe("served");
    expect(asked).toBe(1);
  });

  test("a verification that throws is never taken as an answer", async () => {
    const now = START_MS;
    const scope = scopeWith(
      async () => {
        throw new Error("store closed");
      },
      async () => managed(),
      () => now,
    );
    await expect(scope.check(REPO, false)).rejects.toThrow();
  });

  test("a stopped check answers at once, and its pass writes nothing", async () => {
    const now = START_MS;
    const slow = Promise.withResolvers<V>();
    let seen: AbortSignal | undefined;
    let recorded = 0;
    const covers = (s: SourceSubject) => s.kind === "repository";
    const scope = createBindingScope({
      registries: [
        {
          covers,
          verify: (_s, signal) => {
            seen = signal;
            return slow.promise;
          },
        },
      ],
      instanceId: "hub-a",
      reuse: { forMs: 60_000, nowMs: () => now },
      onVerified: async () => {
        recorded += 1;
        return true;
      },
    });
    const stop = new AbortController();
    const checking = scope.check(REPO, false, stop.signal);
    stop.abort();
    expect(await checking).toMatchObject({
      kind: "unavailable",
      cause: expect.stringContaining("stopped"),
    });
    expect(seen?.aborted).toBe(true);
    slow.resolve(managed());
    await Bun.sleep(0);
    expect(recorded).toBe(0);
  });

  test("one caller's stop leaves a pass that another caller still waits for", async () => {
    const now = START_MS;
    const slow = Promise.withResolvers<V>();
    let seen: AbortSignal | undefined;
    const covers = (s: SourceSubject) => s.kind === "repository";
    const scope = createBindingScope({
      registries: [
        {
          covers,
          verify: (_s, signal) => {
            seen = signal;
            return slow.promise;
          },
        },
      ],
      instanceId: "hub-a",
      reuse: { forMs: 60_000, nowMs: () => now },
    });
    const stop = new AbortController();
    const stopped = scope.check(REPO, false, stop.signal);
    const waiting = scope.check(REPO, false);
    stop.abort();
    expect((await stopped).kind).toBe("unavailable");
    expect(seen?.aborted).toBe(false);
    slow.resolve(managed());
    expect((await waiting).kind).toBe("served");
  });

  test("a check after every waiter stopped starts a new pass instead of joining the stopped one", async () => {
    const now = START_MS;
    const passes: {
      signal: AbortSignal | undefined;
      answer: PromiseWithResolvers<V>;
    }[] = [];
    const covers = (s: SourceSubject) => s.kind === "repository";
    const scope = createBindingScope({
      registries: [
        {
          covers,
          verify: (_s, signal) => {
            const answer = Promise.withResolvers<V>();
            passes.push({ signal, answer });
            return answer.promise;
          },
        },
      ],
      instanceId: "hub-a",
      reuse: { forMs: 60_000, nowMs: () => now },
    });
    const stop = new AbortController();
    const stopped = scope.check(REPO, false, stop.signal);
    stop.abort();
    expect((await stopped).kind).toBe("unavailable");
    const next = scope.check(REPO, false);
    expect(passes).toHaveLength(2);
    expect(passes[1]?.signal?.aborted).toBe(false);
    // The stopped pass settles after its replacement started, and its cleanup
    // leaves the replacement joinable.
    passes[0]?.answer.resolve(managed());
    await Bun.sleep(0);
    const joined = scope.check(REPO, false);
    expect(passes).toHaveLength(2);
    passes[1]?.answer.resolve(managed());
    expect((await next).kind).toBe("served");
    expect((await joined).kind).toBe("served");
  });

  test("a stopped pass that fails afterwards leaves no unhandled rejection", async () => {
    const slow = Promise.withResolvers<V>();
    const covers = (s: SourceSubject) => s.kind === "repository";
    const scope = createBindingScope({
      registries: [{ covers, verify: () => slow.promise }],
      instanceId: "hub-a",
      reuse: { forMs: 60_000, nowMs: () => START_MS },
    });
    let unhandled = 0;
    const count = () => {
      unhandled += 1;
    };
    process.on("unhandledRejection", count);
    try {
      const stop = new AbortController();
      const checking = scope.check(REPO, false, stop.signal);
      stop.abort();
      expect((await checking).kind).toBe("unavailable");
      slow.reject(new Error("the store closed"));
      await Bun.sleep(5);
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", count);
    }
  });
});
