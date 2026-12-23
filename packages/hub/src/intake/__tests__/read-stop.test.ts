import { expect, test } from "bun:test";
import { createHarness, TRACKER } from "../../core/__tests__/harness.ts";
import type { RepositorySubject } from "../../core/source-bindings/subjects.ts";
import { startRead } from "../read.ts";
import type { ScopeAnswer, SourceScope } from "../scope.ts";

const SUBJECT: RepositorySubject = {
  kind: "repository",
  forgeId: "github",
  ownerId: "7",
  repoId: "11",
};

const served: ScopeAnswer = { kind: "served", authorityGeneration: 1 };

function sourceOf(
  scope: SourceScope,
  harness = createHarness(),
): Parameters<typeof startRead>[0] {
  return {
    key: TRACKER,
    governed: harness,
    requestId: () => "read-stop",
    scope,
    async transport() {
      return { kind: "success", value: { data: {} } };
    },
  };
}

test("a post-read scope check receives the signal that stops the read", async () => {
  const harness = createHarness();
  const seen: (AbortSignal | undefined)[] = [];
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<ScopeAnswer>();
  const source = sourceOf(
    {
      check(_subject, _priority, signal) {
        seen.push(signal);
        if (seen.length === 1) return Promise.resolve(served);
        started.resolve();
        return blocked.promise;
      },
    },
    harness,
  );
  const stop = new AbortController();
  const reader = startRead(source, SUBJECT, stop.signal);
  const reading = reader.page({ operation: "Read", query: "", variables: {} });
  await started.promise;
  stop.abort();
  expect(await reading).toMatchObject({
    ok: false,
    failure: { code: "cancelled" },
  });
  expect(seen[1]?.aborted).toBe(true);
  blocked.resolve(served);
});

test("a read that runs out of time stops its post-read scope check", async () => {
  const harness = createHarness();
  const seen: (AbortSignal | undefined)[] = [];
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<ScopeAnswer>();
  const source = sourceOf(
    {
      check(_subject, _priority, signal) {
        seen.push(signal);
        if (seen.length === 1) return Promise.resolve(served);
        started.resolve();
        return blocked.promise;
      },
    },
    harness,
  );
  const reader = startRead(source, SUBJECT, undefined);
  const reading = reader.page({ operation: "Read", query: "", variables: {} });
  await started.promise;
  await harness.clock.advance(10_000);
  expect(await reading).toMatchObject({
    ok: false,
    failure: { code: "deadline-passed" },
  });
  expect(seen[1]?.aborted).toBe(true);
  blocked.resolve(served);
});

test("a read cancelled while a scope answer is applied reports cancelled, not the deadline", async () => {
  const harness = createHarness();
  let checks = 0;
  const stop = new AbortController();
  const source = sourceOf(
    {
      check() {
        checks += 1;
        if (checks === 1) return Promise.resolve(served);
        return Promise.resolve({
          kind: "served",
          get authorityGeneration() {
            stop.abort();
            return 1;
          },
        });
      },
    },
    harness,
  );
  const reader = startRead(source, SUBJECT, stop.signal);
  expect(
    await reader.page({ operation: "Read", query: "", variables: {} }),
  ).toMatchObject({
    ok: false,
    failure: { code: "cancelled" },
  });
  expect(checks).toBe(2);
});

test("a cancelled read whose scope check honours the signal reports cancelled, not an unverified scope", async () => {
  const harness = createHarness();
  let checks = 0;
  const started = Promise.withResolvers<void>();
  const source = sourceOf(
    {
      check(_subject, _priority, signal) {
        checks += 1;
        if (checks === 1) return Promise.resolve(served);
        started.resolve();
        // As the registry scope does: a stopped check answers unavailable.
        return new Promise<ScopeAnswer>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ kind: "unavailable", cause: "stopped" }),
            { once: true },
          );
        });
      },
    },
    harness,
  );
  const stop = new AbortController();
  const reader = startRead(source, SUBJECT, stop.signal);
  const reading = reader.page({ operation: "Read", query: "", variables: {} });
  await started.promise;
  stop.abort();
  expect(await reading).toMatchObject({
    ok: false,
    failure: { code: "cancelled" },
  });
});
