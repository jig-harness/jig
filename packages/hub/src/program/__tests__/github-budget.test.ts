import { expect, test } from "bun:test";
import { createHarness } from "../../core/__tests__/harness.ts";
import { startDeadline } from "../../core/clock.ts";
import { governedCall } from "../../core/governed-call.ts";
import { governance } from "../sources.ts";

test("a busy repository leaves requests for a quiet repository and the reserve", async () => {
  const { clock } = createHarness();
  const governed = governance({
    clock,
    config: {
      registries: [],
      checkpointKeys: [],
      github: {
        callsPerHour: 12,
        webhookSecretFiles: [],
        owners: [{ ownerId: "7", tokenFile: "/token" }],
        repositories: ["11", "12"].map((repositoryId) => ({
          ownerId: "7",
          owner: "example",
          name: `repo-${repositoryId}`,
          repositoryId,
        })),
      },
    },
  });
  const sent: string[] = [];
  const key = "github-reads.7";
  function read(budgetKey: string) {
    return governedCall(governed, {
      key,
      budgetKey,
      cost: 1,
      deadline: startDeadline(clock, { allowancesMs: [1_000] }),
      requestId: crypto.randomUUID(),
      async send() {
        sent.push(budgetKey);
        return { kind: "success", value: null };
      },
    });
  }
  for (let index = 0; index < 4; index += 1)
    expect(await read(`${key}.repo.11`)).toMatchObject({ ok: true });
  expect(await read(`${key}.repo.11`)).toMatchObject({
    ok: false,
    failure: { code: "budget-exhausted" },
  });
  expect(await read(`${key}.repo.12`)).toMatchObject({ ok: true });
  expect(await read(`${key}.reserve`)).toMatchObject({ ok: true });
  expect(await read(`${key}.reserve`)).toMatchObject({ ok: true });
  expect(await read(`${key}.probe`)).toMatchObject({ ok: true });
  expect(sent).toHaveLength(8);
});
