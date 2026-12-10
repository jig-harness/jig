/**
 * A drive pass's read of its own pull request from the hub's copy
 * (`plugin/hub/host/pass-read.ts`): one signed `read` under the watch
 * credential, its copy when the hub holds one inside the pass's bound, and
 * why the pass reads the forge otherwise.
 */
import { expect, test } from "bun:test";
import {
  budgetGovernor,
  memoryBudgetStore,
} from "../../../shared/outbound/budget.ts";
import {
  type CallRecord,
  withLedgerWriter,
} from "../../../shared/outbound/ledger.ts";
import { readPassPull } from "../pass-read.ts";
import { signedAnswer, signingKey } from "./signed-hub.ts";

const key = signingKey();
const url = "https://hub.internal";
const watch = {
  target: { url, fingerprint: key.fingerprint },
  credential: "w".repeat(43),
};
const pull = { repository: "Example/Widgets", pull: 7 };
const BOUND = 1_765_000_000_000;

/** A copy of pull request 7 confirmed at `confirmedAt` holding `facts`. */
const copy = (
  confirmedAt: number | null,
  facts: Record<string, unknown> = {},
) => ({
  target: "pull:7",
  open: true,
  active: true,
  confirmedAt,
  facts: Object.fromEntries(
    Object.entries(facts).map(([name, value]) => [
      name,
      { value, version: 1, copiedAt: BOUND, confirmedAt },
    ]),
  ),
});

/** Read pull request 7 against a hub that answers `body` at `status`, keeping what was sent. */
async function readFrom(body: unknown, status = 200) {
  const sent: Array<{
    url: string;
    authorization: string | null;
    body: unknown;
  }> = [];
  const fetchImpl = (async (address: string, input: RequestInit) => {
    const headers = new Headers(input.headers);
    sent.push({
      url: address,
      authorization: headers.get("authorization"),
      body: JSON.parse(String(input.body)),
    });
    return signedAnswer(key, headers, body, status);
  }) as unknown as typeof fetch;
  const ledger: CallRecord[] = [];
  const answer = await withLedgerWriter(
    (row) => ledger.push(row),
    () =>
      readPassPull(watch, pull, {
        notOlderThan: BOUND,
        timeoutMs: 2_000,
        fetchImpl,
        governor: budgetGovernor(memoryBudgetStore()),
      }),
  );
  return { answer, sent, ledger };
}

test("a fresh copy is one signed read of the pull request alone, under the watch credential, at the pass's bound", async () => {
  const held = copy(BOUND + 5, {
    head: "a".repeat(40),
    pullReadIncomplete: false,
  });
  const { answer, sent, ledger } = await readFrom({ targets: [held] });
  expect(answer).toEqual({
    ok: true,
    value: {
      target: "pull:7",
      open: true,
      active: true,
      confirmedAt: BOUND + 5,
      facts: {
        head: {
          value: "a".repeat(40),
          version: 1,
          copiedAt: BOUND,
          confirmedAt: BOUND + 5,
        },
        pullReadIncomplete: {
          value: false,
          version: 1,
          copiedAt: BOUND,
          confirmedAt: BOUND + 5,
        },
      },
    },
  });
  expect(sent).toEqual([
    {
      url: `${url}/v1/read`,
      authorization: `Bearer ${"w".repeat(43)}`,
      body: {
        targets: [{ kind: "pull", repository: "Example/Widgets", pull: 7 }],
        notOlderThan: BOUND,
        activeNotOlderThan: BOUND,
      },
    },
  ]);
  // One request to the hub, recorded in the ledger; none to the forge.
  expect(
    ledger.map((row) => [row.system, row.operation, row.requests]),
  ).toEqual([["hub", "read", 1]]);
});

test("a copy the hub cannot serve within the bound says why, and is no copy", async () => {
  const cases: Array<[unknown, string, string]> = [
    [{ targets: [null] }, "absent", "holds no copy"],
    [
      {
        targets: [copy(BOUND - 61_000)],
        failures: [{ index: 0, code: "unreachable", cause: "refresh-late" }],
      },
      "stale",
      "61s before the pass's bound (unreachable: refresh-late)",
    ],
    [
      {
        targets: [copy(BOUND - 1)],
        failures: [
          { index: 0, code: "rate-limited", cause: "read-through-budget" },
        ],
      },
      "stale",
      "read-through-budget",
    ],
    [{ targets: [copy(null)] }, "stale", "no read has confirmed"],
    [
      { targets: [copy(BOUND, { pullReadIncomplete: "too many check runs" })] },
      "incomplete",
      "too many check runs",
    ],
    [{ targets: ["oversized"] }, "oversized", "does not fit"],
    [{ targets: ["deferred"] }, "oversized", "does not fit"],
    [{ targets: [] }, "malformed", "not one"],
    [
      { targets: [{ ...copy(BOUND), target: "pull:8" }] },
      "malformed",
      "pull:8",
    ],
  ];
  for (const [body, code, says] of cases) {
    const { answer } = await readFrom(body);
    expect(answer).toMatchObject({ ok: false, failure: { code } });
    if (!answer.ok) expect(answer.failure.reason).toContain(says);
  }
});

test("a refusal and a hub that does not answer send the pass to the forge, with the call's failure", async () => {
  const refused = await readFrom(
    {
      error: {
        code: "invalid-credential",
        reason: "a live host credential is required",
      },
    },
    401,
  );
  expect(refused.answer).toMatchObject({
    ok: false,
    failure: {
      code: "refused",
      outbound: { code: "unauthorized", protocolCode: "invalid-credential" },
    },
  });
  const unsigned = await readPassPull(watch, pull, {
    notOlderThan: BOUND,
    timeoutMs: 2_000,
    fetchImpl: (async () =>
      new Response("not found", { status: 404 })) as unknown as typeof fetch,
    governor: budgetGovernor(memoryBudgetStore()),
  });
  expect(unsigned).toMatchObject({
    ok: false,
    failure: { code: "unanswered", outbound: { code: "unreachable" } },
  });
});
