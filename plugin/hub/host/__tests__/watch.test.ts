import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  budgetGovernor,
  type BudgetGovernor,
  memoryBudgetStore,
} from "../../../shared/outbound/budget.ts";
import { budgetGovernorWith } from "../../../shared/outbound/budget-governor.ts";
import { outboundOf } from "../../../shared/outbound/failure.ts";
import {
  type CallRecord,
  withLedgerWriter,
} from "../../../shared/outbound/ledger.ts";
import { currentMs } from "../../../shared/time.ts";
import { CHANGE_KINDS } from "../../core/change-kinds.ts";
import { callHub } from "../client.ts";
import { writeHubCredentials } from "../credentials.ts";
import { hostHubWatch, readWatchAnswer, watchPull } from "../watch.ts";
import { signedAnswer, signingKey } from "./signed-hub.ts";

const key = signingKey();
const url = "https://hub.internal";
const pull = { repository: "Example/Widgets", pull: 7 };
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

test("an answer names the kinds that moved for the watched pull request alone", () => {
  expect(
    readWatchAnswer(
      {
        cursor: "c2",
        changes: [
          {
            kind: "pull",
            repository: "example/widgets",
            pull: 7,
            version: 3,
            kinds: ["checks"],
          },
          {
            kind: "pull",
            repository: "example/widgets",
            pull: 8,
            version: 4,
            kinds: ["head"],
          },
          {
            kind: "pull",
            repository: "example/widgets",
            pull: 7,
            version: 5,
            kinds: ["comments", "checks"],
          },
        ],
      },
      pull,
    ),
  ).toEqual({ cursor: "c2", moved: ["checks", "comments"] });
  expect(readWatchAnswer({ cursor: "c2", changes: [] }, pull)).toEqual({
    cursor: "c2",
    moved: [],
  });
  // A resynchronization moves every kind once.
  expect(
    readWatchAnswer(
      { cursor: "c3", changes: [], resync: { code: "cursor-expired" } },
      pull,
    ),
  ).toEqual({ cursor: "c3", moved: CHANGE_KINDS });
  // A kind this release does not know moves every kind.
  expect(
    readWatchAnswer(
      {
        cursor: "c4",
        changes: [
          {
            kind: "pull",
            repository: "example/widgets",
            pull: 7,
            kinds: ["merge-queue"],
          },
        ],
      },
      pull,
    )?.moved,
  ).toEqual(CHANGE_KINDS);
  for (const body of [
    null,
    {},
    { cursor: "", changes: [] },
    { cursor: "c", changes: [3] },
  ])
    expect(readWatchAnswer(body, pull)).toBeNull();
});

test("a watch call carries the cursor, the pull request and a hold, under the watch credential and a deadline longer than the other calls'", async () => {
  const sent: { url: string; authorization: string | null; body: unknown }[] =
    [];
  const fetchImpl = (async (address: string, input: RequestInit) => {
    const headers = new Headers(input.headers);
    sent.push({
      url: address,
      authorization: headers.get("authorization"),
      body: JSON.parse(String(input.body)),
    });
    // Answered after the ordinary two-second ceiling.
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2_300);
      input.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(input.signal?.reason);
      });
    });
    return signedAnswer(key, headers, {
      cursor: "c9",
      changes: [
        {
          kind: "pull",
          repository: "example/widgets",
          pull: 7,
          version: 9,
          kinds: ["reviews"],
        },
      ],
    });
  }) as unknown as typeof fetch;
  const ledger: CallRecord[] = [];
  const answer = await withLedgerWriter(
    (row) => ledger.push(row),
    () =>
      watchPull(
        {
          target: { url, fingerprint: key.fingerprint },
          credential: "w".repeat(43),
        },
        pull,
        {
          cursor: "c8",
          holdMs: 20_000,
          timeoutMs: 25_000,
          fetchImpl,
          governor: budgetGovernor(memoryBudgetStore()),
        },
      ),
  );
  expect(answer).toEqual({
    ok: true,
    value: { cursor: "c9", moved: ["reviews"] },
  });
  expect(sent).toEqual([
    {
      url: `${url}/v1/changes`,
      authorization: `Bearer ${"w".repeat(43)}`,
      body: {
        cursor: "c8",
        targets: [{ kind: "pull", repository: "Example/Widgets", pull: 7 }],
        holdMs: 20_000,
      },
    },
  ]);
  // One request to the hub, recorded in the ledger; none to the forge.
  expect(
    ledger.map((row) => [row.system, row.operation, row.requests]),
  ).toEqual([["hub", "changes", 1]]);

  // Any other call keeps its two-second ceiling.
  const slow = await callHub(
    { url, fingerprint: key.fingerprint },
    "hello",
    {},
    {
      credential: "c".repeat(43),
      timeoutMs: 25_000,
      fetchImpl,
      governor: budgetGovernor(memoryBudgetStore()),
    },
  );
  expect(slow).toMatchObject({ ok: false, failure: { code: "unreachable" } });
}, 15_000);

/** A watch call the hub answers with `body` at `status`, signed as the hub signs. */
async function watchRefusedBy(body: unknown, status: number) {
  const governor = budgetGovernor(memoryBudgetStore());
  let requests = 0;
  const fetchImpl: typeof fetch = Object.assign(
    async (_address: Parameters<typeof fetch>[0], input?: RequestInit) => {
      requests++;
      return signedAnswer(key, new Headers(input?.headers), body, status);
    },
    { preconnect: fetch.preconnect },
  );
  const watch = () =>
    watchPull(
      {
        target: { url, fingerprint: key.fingerprint },
        credential: "w".repeat(43),
      },
      pull,
      {
        cursor: "c8",
        holdMs: 20_000,
        timeoutMs: 25_000,
        fetchImpl,
        governor,
      },
    );
  const answer = await watch();
  async function checkBudget(until: number) {
    const held = await watch();
    expect(outboundOf(held.ok ? null : held.failure)).toMatchObject({
      code: "rate-limited",
      until,
    });
    expect(requests).toBe(1);
  }
  return { answer, checkBudget };
}

test("a signed hub refusal that names no time rests on the transport's fallback", async () => {
  const before = currentMs();
  const { answer, checkBudget } = await watchRefusedBy(
    { error: { code: "too-many-held-calls" } },
    429,
  );
  expect(answer).toMatchObject({
    ok: false,
    failure: { code: "too-many-held-calls" },
  });
  const until = outboundOf(answer.ok ? null : answer.failure)?.until ?? 0;
  expect(until).toBeGreaterThanOrEqual(before + 60_000);
  await checkBudget(until);
});

test.each([
  [120_000, 120_000],
  [1_000, 60_000],
])(
  "a signed hub retry of %i ms holds the watch budget for at least %i ms",
  async (retryMs, minimum) => {
    const before = currentMs();
    const { answer, checkBudget } = await watchRefusedBy(
      { error: { code: "too-many-held-calls", retryMs } },
      429,
    );
    expect(answer).toMatchObject({
      ok: false,
      failure: { code: "too-many-held-calls" },
    });
    const outbound = outboundOf(answer.ok ? null : answer.failure);
    expect(outbound).toMatchObject({
      code: "rate-limited",
      retryAfterMs: retryMs,
    });
    const until = outbound?.until ?? 0;
    expect(until).toBeGreaterThanOrEqual(before + minimum);
    await checkBudget(until);
  },
);

test("a signed retry never shortens the hold a governor cannot render", async () => {
  // `heldUntil` is the interface's optional read: a governor that keeps
  // the records but cannot render the hold still records the fallback
  // floor, so the failure it answers with must not name the shorter
  // signed retry as the hold's end.
  const full = budgetGovernorWith(memoryBudgetStore());
  const governor: BudgetGovernor = {
    admit: full.admit,
    observe: full.observe,
  };
  const before = currentMs();
  const fetchImpl: typeof fetch = Object.assign(
    async (_address: Parameters<typeof fetch>[0], input?: RequestInit) =>
      signedAnswer(
        key,
        new Headers(input?.headers),
        { error: { code: "too-many-held-calls", retryMs: 1_000 } },
        429,
      ),
    { preconnect: fetch.preconnect },
  );
  const answer = await withLedgerWriter(
    () => undefined,
    () =>
      watchPull(
        {
          target: { url, fingerprint: key.fingerprint },
          credential: "w".repeat(43),
        },
        pull,
        {
          cursor: "c8",
          holdMs: 20_000,
          timeoutMs: 25_000,
          fetchImpl,
          governor,
        },
      ),
  );
  expect(answer).toMatchObject({ ok: false });
  const outbound = outboundOf(answer.ok ? null : answer.failure);
  expect(outbound).toMatchObject({ code: "rate-limited" });
  expect(outbound?.until).toBeGreaterThanOrEqual(before + 60_000);
});

test("the host watches only the hub its machine file names and it enrolled in", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-watch-"));
  dirs.push(dir);
  const machine = join(dir, "dispatch.yaml");
  const credentials = join(dir, "hub", "credentials.json");
  writeFileSync(machine, "repositories: []\n");
  expect(hostHubWatch(machine, credentials)).toEqual({ ok: true, value: null });
  writeFileSync(
    machine,
    `repositories: []\nhub: { url: "${url}", fingerprint: "${key.fingerprint}" }\n`,
  );
  expect(hostHubWatch(machine, credentials)).toMatchObject({
    ok: false,
    failure: {
      code: "unusable",
      reason: "this host is not enrolled in its hub",
    },
  });
  const enrolled = {
    host: "host-1",
    credential: "h".repeat(43),
    watchCredential: "w".repeat(43),
    expiresAt: 4_102_444_800_000,
    url,
    fingerprint: key.fingerprint,
  };
  expect(writeHubCredentials(enrolled, credentials).ok).toBe(true);
  expect(hostHubWatch(machine, credentials)).toEqual({
    ok: true,
    value: {
      target: { url, fingerprint: key.fingerprint },
      credential: "w".repeat(43),
    },
  });
  expect(
    writeHubCredentials(
      { ...enrolled, fingerprint: signingKey().fingerprint },
      credentials,
    ).ok,
  ).toBe(true);
  expect(hostHubWatch(machine, credentials)).toMatchObject({
    ok: false,
    failure: { code: "unusable" },
  });
});
