import { describe, expect, test } from "bun:test";
import { TransientRegistryError } from "../git-ref-store.ts";
import type { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import {
  append,
  delegate,
  REPO,
  refused,
  seededStore,
  service,
} from "./fixtures.ts";

const ACTIVATE = { instanceId: "hub-a", unresolvedSends: 0 };

/** Another subject's change lands just before each update, so the update finds the head moved. */
function contended(store: MemoryGitRefStore) {
  let calls = 0;
  const gated = delegate(store, {
    async updateRef(branch, next, expected) {
      calls += 1;
      await append(store, { [`repos/other-${calls}.json`]: "{}\n" });
      return store.updateRef(branch, next, expected);
    },
  });
  return { gated, calls: () => calls };
}

/** Every update fails with `error`, after landing when `land` says so. */
function failing(
  store: MemoryGitRefStore,
  error: (call: number) => Error | null,
  land = false,
) {
  let calls = 0;
  const gated = delegate(store, {
    async updateRef(branch, next, expected) {
      calls += 1;
      const failure = error(calls);
      if (failure === null || land) {
        const answer = await store.updateRef(branch, next, expected);
        if (failure === null) return answer;
      }
      throw failure;
    },
  });
  return { gated, calls: () => calls };
}

describe("an update without a clear answer is settled by reading back", () => {
  test("an update that failed after it landed is reported as landed", async () => {
    const store = await seededStore();
    const { gated, calls } = failing(
      store,
      () => new TransientRegistryError("connection reset after the write"),
      true,
    );
    expect(await service(gated).activate(REPO, ACTIVATE)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });
    expect(calls()).toBe(1);
  });

  test("an update that failed without landing is tried again on the reread head", async () => {
    const store = await seededStore();
    const { gated, calls } = failing(store, (call) =>
      call === 1 ? new Error("ref lock held") : null,
    );
    expect(await service(gated).activate(REPO, ACTIVATE)).toMatchObject({
      mode: "managed",
      authorityGeneration: 1,
    });
    expect(calls()).toBe(2);
  });

  test("an update the store reports done but that did not land is a readback mismatch", async () => {
    const store = await seededStore();
    const lying = delegate(store, { updateRef: async () => "updated" });
    expect(await service(lying).activate(REPO, ACTIVATE)).toMatchObject(
      refused("readback-mismatch"),
    );
  });

  test("updates that keep losing to other subjects end as contended", async () => {
    const store = await seededStore();
    const { gated, calls } = contended(store);
    expect(await service(gated).activate(REPO, ACTIVATE)).toMatchObject(
      refused("registry-contended"),
    );
    expect(calls()).toBe(3);
  });

  test("updates that keep failing without an answer end as failed, naming the last error", async () => {
    const store = await seededStore();
    const { gated, calls } = failing(
      store,
      (call) => new Error(`ref lock held (${call})`),
    );
    expect(await service(gated).activate(REPO, ACTIVATE)).toMatchObject({
      ...refused("registry-update-failed"),
      reason: expect.stringMatching(
        /^registry-update-failed: .*\(last: ref lock held \(3\)\)$/,
      ),
    });
    expect(calls()).toBe(3);
  });

  test("the last attempt decides the reason when conflicts and failures mix", async () => {
    for (const [failAt, reason] of [
      [3, "registry-update-failed"],
      [1, "registry-contended"],
    ] as const) {
      const store = await seededStore();
      let calls = 0;
      const mixed = delegate(store, {
        async updateRef(branch, next, expected) {
          calls += 1;
          if (calls === failAt) throw new Error("ref lock held");
          await append(store, { [`repos/other-${calls}.json`]: "{}\n" });
          return store.updateRef(branch, next, expected);
        },
      });
      expect(await service(mixed).activate(REPO, ACTIVATE)).toMatchObject(
        refused(reason),
      );
    }
  });
});
