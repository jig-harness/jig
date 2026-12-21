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
