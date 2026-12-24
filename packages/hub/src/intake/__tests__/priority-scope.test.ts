import { expect, test } from "bun:test";
import { createHarness, TRACKER } from "../../core/__tests__/harness.ts";
import { createBoundScope } from "../bound-scope.ts";
import { startRead } from "../read.ts";

test("a priority read verifies its binding through the priority scope before and after sending", async () => {
  const subject = {
    kind: "repository",
    forgeId: "github",
    ownerId: "7",
    repoId: "11",
  } as const;
  const scope = createBoundScope({
    sources: [{ subject, scans: [] }],
    storage: {
      async addPartition() {
        return { ok: true, changed: false };
      },
    },
    scope: {
      async check(_subject: typeof subject, priority?: boolean) {
        return priority
          ? { kind: "served", authorityGeneration: 1 }
          : { kind: "unavailable", cause: "rate-limited" };
      },
    },
  });
  const reader = startRead(
    {
      key: TRACKER,
      governed: createHarness(),
      scope,
      priority: true,
      requestId: () => "priority",
      async transport() {
        return { kind: "success", value: { data: {} } };
      },
    },
    subject,
    undefined,
  );
  expect(
    await reader.page({ operation: "Read", query: "", variables: {} }),
  ).toMatchObject({ ok: true, value: { authorityGeneration: 1 } });
});

test("an owner batch keeps each repository's own binding generation", async () => {
  const first = {
    kind: "repository",
    forgeId: "github",
    ownerId: "7",
    repoId: "11",
  } as const;
  const second = { ...first, repoId: "12" };
  let secondGeneration = 2;
  let sends = 0;
  for (const changes of [false, true]) {
    const reader = startRead(
      {
        key: TRACKER,
        governed: createHarness(),
        additionalSubjects: [second],
        scope: {
          async check(subject) {
            return {
              kind: "served",
              authorityGeneration: subject === first ? 1 : secondGeneration,
            };
          },
        },
        requestId: () => "batch",
        async transport() {
          sends += 1;
          if (changes) secondGeneration += 1;
          return { kind: "success", value: { data: {} } };
        },
      },
      first,
      undefined,
    );
    const answer = await reader.page({
      operation: "Read",
      query: "",
      variables: {},
    });
    if (changes)
      expect(answer).toMatchObject({
        ok: false,
        failure: { code: "outside-scope" },
      });
    else
      expect(answer).toMatchObject({
        ok: true,
        value: { authorityGeneration: 1 },
      });
  }
  expect(sends).toBe(2);
});
