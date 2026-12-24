import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMemoryBreakerStore } from "../../../adapters/memory-breaker-store.ts";
import { createMemoryBudget } from "../../../adapters/memory-budget.ts";
import { createMemoryDeliveryStore } from "../../../adapters/chat/memory-delivery-store.ts";
import { createSqliteDeliveryStore } from "../../../adapters/chat/sqlite-delivery-store.ts";
import { migrateHub } from "../../../storage/schema.ts";
import { createRegistry } from "../../breaker-registry.ts";
import { createTimeTrust } from "../../clock.ts";
import type { GovernedDependencies } from "../../governed-call.ts";
import { createScriptedClock } from "../../__tests__/scripted-clock.ts";
import { createSlackNotifier, DEFAULT_NOTIFY_DEADLINE_MS } from "../notify.ts";
import {
  assertReadOnlyPayload,
  renderReadOnlySlackNotice,
  SLACK_MAX_TEXT,
} from "../notify-render.ts";
import {
  RETIRED_NOTICE_MECHANISMS,
  type ReadOnlyNotice,
  type ReadOnlySlackWebhookPayload,
  type SlackWebhookSendResult,
  type SlackWebhookTransport,
} from "../notify-types.ts";

const DESTINATION = "slack-team-default";

function setupGoverned(options?: { capacity?: number }) {
  const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
  const registry = createRegistry([
    {
      key: DESTINATION,
      scopeId: "slack-default",
      destination: "https://hooks.slack.example/services/T0/B0/secret-token",
      safeCheck: false,
      backoff: { baseMs: 10_000, capMs: 60_000 },
      probeLeaseMs: 15_000,
    },
  ]);
  if (!registry.ok) throw new Error("invalid test registry");
  const trust = createTimeTrust(clock, {
    acceptedSkewMs: 1_000,
    settleMs: 30_000,
  });
  const governed: GovernedDependencies = {
    clock,
    store: createMemoryBreakerStore({ recoveryEpoch: 1 }),
    budget: createMemoryBudget({
      capacity: options?.capacity ?? 100,
      clock,
      trust,
    }),
    registry: registry.value,
    trust,
  };
  return { clock, governed };
}

function sampleNotice(overrides: Partial<ReadOnlyNotice> = {}): ReadOnlyNotice {
  return {
    occurrence: "sample/widgets#pr:42:parked:1",
    destination: DESTINATION,
    repoId: "sample/widgets",
    target: "PR #42",
    cause: "parked",
    key: "sample/widgets PR #42 parked",
    summary: "PR #42 (Add widget cache) is parked awaiting a human decision.",
    address: "drive@sample/widgets#42",
    links: {
      pullRequest: "https://github.com/sample/widgets/pull/42",
    },
    acts: [
      "jig send drive@sample/widgets#42 answer cache-ttl --choose 5m --decision sha256:abcd",
    ],
    decisions: [
      {
        key: "cache-ttl",
        digest: "sha256:abcd",
        question: "What cache TTL should we default to?",
        recommendation: "5m balances freshness and cost",
        options: [
          {
            name: "5m",
            changes: "Sets default TTL to 5 minutes",
            costs: "Up to 5m staleness",
            recommended: true,
          },
          {
            name: "30s",
            changes: "Sets default TTL to 30 seconds",
            costs: "10x higher read load",
            recommended: false,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("OP-EXT-01 read-only Slack notifier", () => {
  test("renders read-only Slack payload matching v0.442.5 parity, escaping markup and scrubbing secrets", () => {
    const rendered = renderReadOnlySlackNotice(
      sampleNotice({
        summary:
          "Mentions <!channel> and <@U12345> with token xoxb-1234567890-abcdef123456 and /home/alice/secret.key",
        decisions: [
          {
            key: "cache-ttl",
            question: "Pick <https://evil.example|click> & keep safe?",
            recommendation: "Use 5m",
            options: [
              {
                name: "5m",
                changes: "Default 5m",
                costs: null,
                recommended: true,
              },
            ],
          },
        ],
      }),
    );
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;

    const payload = rendered.value;
    expect(Object.keys(payload).sort()).toEqual([
      "text",
      "unfurl_links",
      "unfurl_media",
    ]);
    expect(payload.unfurl_links).toBe(false);
    expect(payload.unfurl_media).toBe(false);
    expect(assertReadOnlyPayload(payload)).toBe(true);

    // Key line comes first (v0.442.5 parity)
    expect(payload.text.split("\n")[0]).toBe("sample/widgets PR #42 parked");
    // Escapes Slack control markup so untrusted records cannot ping channels or spoof links
    expect(payload.text).not.toContain("<!channel>");
    expect(payload.text).not.toContain("<@U12345>");
    expect(payload.text).not.toContain("<https://evil.example|click>");
    expect(payload.text).toContain("&lt;!channel&gt;");
    expect(payload.text).toContain("&lt;@U12345&gt;");
    expect(payload.text).toContain("&amp;");
    // Scrubs tokens and local paths
    expect(payload.text).not.toContain("xoxb-1234567890");
    expect(payload.text).not.toContain("/home/alice/secret.key");
    expect(payload.text).toContain("[redacted]");
    // Includes structured decision, copy-only act, address, and safe link
    expect(payload.text).toContain("- cache-ttl:");
    expect(payload.text).toContain("Option: 5m (recommended)");
    expect(payload.text).toContain("Address: drive@sample/widgets#42");
    expect(payload.text).toContain("https://github.com/sample/widgets/pull/42");
  });

  test("truncates oversized notices to SLACK_MAX_TEXT while preserving key line and link", () => {
    const rendered = renderReadOnlySlackNotice(
      sampleNotice({
        summary: "x".repeat(6000),
        decisions: [],
        acts: [],
      }),
    );
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.value.text.length).toBeLessThanOrEqual(SLACK_MAX_TEXT);
    expect(rendered.value.text.startsWith("sample/widgets PR #42 parked")).toBe(
      true,
    );
    expect(rendered.value.text).toContain(
      "https://github.com/sample/widgets/pull/42",
    );
  });

  test("rejects any notification carrying interactive actions, buttons, or blocks", async () => {
    const { governed } = setupGoverned();
    const sent: ReadOnlySlackWebhookPayload[] = [];
    const transport: SlackWebhookTransport = {
      async send({ payload }) {
        sent.push(payload);
        return {
          kind: "success",
          value: { status: 200, host: "hooks.slack.example" },
        };
      },
    };
    const notifier = createSlackNotifier({
      governed,
      store: createMemoryDeliveryStore(),
      transport,
    });

    for (const forbiddenField of [
      "actions",
      "blocks",
      "buttons",
      "attachments",
      "actionId",
      "callbackId",
    ]) {
      const poisoned = {
        ...sampleNotice({ occurrence: `poison-${forbiddenField}` }),
        [forbiddenField]: [{ type: "button", action_id: "approve" }],
      } as unknown as ReadOnlyNotice;
      const result = await notifier.notify(poisoned);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.failure.code).toBe("action-forbidden");
        expect(result.failure.requests).toBe(0);
      }
    }
    expect(sent).toHaveLength(0);
    expect(
      assertReadOnlyPayload({
        text: "hi",
        unfurl_links: false,
        unfurl_media: false,
        blocks: [{ type: "actions" }],
      }),
    ).toBe(false);
  });

  test("sends once per (destination, occurrence) on SQLite pending_delivery and deduplicates replays", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { governed } = setupGoverned();
    let sends = 0;
    const transport: SlackWebhookTransport = {
      async send() {
        sends += 1;
        return {
          kind: "success",
          value: { status: 200, host: "hooks.slack.example" },
        };
      },
    };
    const store = createSqliteDeliveryStore(db);
    const notifier = createSlackNotifier({ governed, store, transport });

    const first = await notifier.notify(sampleNotice());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.status).toBe("delivered");
    expect(first.value.receipt.host).toBe("hooks.slack.example");
    expect(JSON.stringify(first.value.receipt)).not.toContain("secret-token");
    expect(sends).toBe(1);

    const replay = await notifier.notify(sampleNotice());
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.value.status).toBe("already-delivered");
    expect(replay.value.receipt).toEqual(first.value.receipt);
    expect(sends).toBe(1);

    // Distinct occurrence delivers once more
    const second = await notifier.notify(
      sampleNotice({
        occurrence: "sample/widgets#pr:42:ready:2",
        cause: "ready",
      }),
    );
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.value.status).toBe("delivered");
    expect(sends).toBe(2);

    const rows = db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM pending_delivery WHERE p = 'work'",
      )
      .get();
    expect(rows?.count).toBe(2);
  });

  test("governs server-fault circuit-breaker holds and retry scheduling without losing the pending delivery", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { clock, governed } = setupGoverned();
    let calls = 0;
    let nextResult: SlackWebhookSendResult = {
      kind: "remote-failure",
      cause: "server-fault",
      exhausted: true,
      floors: [{ atMs: clock.wallMs() + 15_000, trusted: true }],
    };
    const transport: SlackWebhookTransport = {
      async send() {
        calls += 1;
        return nextResult;
      },
    };
    const store = createSqliteDeliveryStore(db);
    const notifier = createSlackNotifier({ governed, store, transport });

    const faulted = await notifier.notify(sampleNotice());
    expect(faulted.ok).toBe(false);
    if (!faulted.ok) {
      expect(faulted.failure.code).toBe("dependency-unavailable");
      expect(faulted.failure.requests).toBe(1);
    }
    expect(calls).toBe(1);

    // While deferred / held by the breaker, a retry makes zero outbound requests
    const held = await notifier.notify(sampleNotice());
    expect(held.ok).toBe(false);
    if (!held.ok) {
      expect(held.failure.requests).toBe(0);
    }
    expect(calls).toBe(1);

    // After the retry floor passes and the breaker is cleared, the same occurrence delivers once
    await clock.advance(20_000);
    await governed.store.transact(DESTINATION, (current) => ({
      next: { ...current, state: "closed", nextProbeAtMs: null, cause: null },
      answer: null,
    }));
    nextResult = {
      kind: "success",
      value: { status: 200, host: "hooks.slack.example" },
    };
    const recovered = await notifier.notify(sampleNotice());
    expect(recovered.ok).toBe(true);
    if (recovered.ok) expect(recovered.value.status).toBe("delivered");
    expect(calls).toBe(2);
  });

  test("defers a concurrent in-flight send for the same occurrence so only one request leaves", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { governed } = setupGoverned();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<SlackWebhookSendResult>();
    let sends = 0;
    const transport: SlackWebhookTransport = {
      send() {
        sends += 1;
        entered.resolve();
        return gate.promise;
      },
    };
    const notifier = createSlackNotifier({
      governed,
      store: createSqliteDeliveryStore(db),
      transport,
    });

    const first = notifier.notify(sampleNotice());
    await entered.promise;
    const concurrent = await notifier.notify(sampleNotice());
    expect(concurrent.ok).toBe(false);
    if (!concurrent.ok) {
      expect(concurrent.failure.code).toBe("rate-limited");
      expect(concurrent.failure.requests).toBe(0);
    }
    expect(sends).toBe(1);

    gate.resolve({
      kind: "success",
      value: { status: 200, host: "hooks.slack.example" },
    });
    const completed = await first;
    expect(completed.ok).toBe(true);
    if (completed.ok) expect(completed.value.status).toBe("delivered");
    expect(sends).toBe(1);
  });

  test("returns rate-limited with zero requests when outbound budget is exhausted", async () => {
    const { governed } = setupGoverned({ capacity: 0 });
    let sends = 0;
    const notifier = createSlackNotifier({
      governed,
      store: createMemoryDeliveryStore(),
      transport: {
        async send() {
          sends += 1;
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });
    const result = await notifier.notify(sampleNotice());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("rate-limited");
      expect(result.failure.requests).toBe(0);
    }
    expect(sends).toBe(0);
  });

  test("lists explicit retirements for every dropped v0.442.5 notification mechanism", () => {
    const ids = RETIRED_NOTICE_MECHANISMS.map((item) => item.id);
    expect(ids).toContain("orca-card");
    expect(ids).toContain("notices-read");
    expect(ids).toContain("timer-renotify-sweep");
    expect(ids).toContain("non-slack-webhooks");
    for (const item of RETIRED_NOTICE_MECHANISMS) {
      expect(item.legacySource.length).toBeGreaterThan(0);
      expect(item.replacement.length).toBeGreaterThan(0);
      expect(item.reason.length).toBeGreaterThan(0);
    }
  });

  test("keeps the read-only notifier strictly separate from the action bridge modules", () => {
    const notifySrc = readFileSync(
      new URL("../notify.ts", import.meta.url),
      "utf8",
    );
    const renderSrc = readFileSync(
      new URL("../notify-render.ts", import.meta.url),
      "utf8",
    );
    for (const src of [notifySrc, renderSrc]) {
      expect(src).not.toMatch(/bridge/i);
      expect(src).not.toMatch(/work-requests/);
      expect(src).not.toMatch(/links\.ts/);
    }
  });

  test("fails closed on corrupt pending_delivery receipts and isolates notification namespace from action rows", async () => {
    const db = new Database(":memory:");
    migrateHub(db);
    const diagnostics: Array<{ phase: string; code: string }> = [];
    const store = createSqliteDeliveryStore(db, {
      onDiagnostic: (event) => diagnostics.push(event),
    });
    const { governed } = setupGoverned();
    let sends = 0;
    const notifier = createSlackNotifier({
      governed,
      store,
      transport: {
        async send() {
          sends += 1;
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });

    const notice = sampleNotice({ occurrence: "occ-corrupt-1" });
    const first = await notifier.notify(notice);
    expect(first.ok).toBe(true);
    expect(sends).toBe(1);

    // Corrupt the persisted JSON receipt in pending_delivery.
    db.run(
      "UPDATE pending_delivery SET receipt = '{not-valid-json' WHERE occurrence = ?",
      ["occ-corrupt-1"],
    );

    const second = await notifier.notify(notice);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.failure.code).toBe("store-unavailable");
      expect(second.failure.requests).toBe(0);
    }
    expect(sends).toBe(1);
    expect(diagnostics.some((d) => d.code === "corrupt-receipt")).toBe(true);

    const fetched = await store.getByOccurrence(
      notice.destination,
      "occ-corrupt-1",
    );
    expect(fetched.ok).toBe(false);

    // Reserved slack-action: destination prefix is rejected by validation.
    const reserved = renderReadOnlySlackNotice(
      sampleNotice({ destination: "slack-action:T0123456789" }),
    );
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.failure.code).toBe("invalid-notice");
  });

  test("rejects malformed nested optional fields without throwing and handles post-send budget failures without duplicate retries", async () => {
    const malformed = [
      { ...sampleNotice(), address: 42 },
      { ...sampleNotice(), links: { pullRequest: 123 } },
      {
        ...sampleNotice(),
        decisions: [
          {
            key: "d1",
            question: 99,
            recommendation: null,
            options: [],
          },
        ],
      },
      {
        ...sampleNotice(),
        decisions: [
          {
            key: "d1",
            question: "Pick",
            recommendation: null,
            options: [
              { name: "a", changes: 123, costs: null, recommended: true },
            ],
          },
        ],
      },
    ];
    for (const candidate of malformed) {
      const checked = renderReadOnlySlackNotice(candidate as never);
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.failure.code).toBe("invalid-notice");
    }

    // Post-send budget settlement failure: Slack accepted (200), settle fails.
    const { governed } = setupGoverned();
    const flakyBudget: typeof governed.budget = {
      reserve: governed.budget.reserve.bind(governed.budget),
      settle: async () => ({
        ok: false,
        failure: { code: "budget-unavailable" },
      }),
      settleRequest: governed.budget.settleRequest.bind(governed.budget),
    };
    const store = createMemoryDeliveryStore();
    let sends = 0;
    const notifier = createSlackNotifier({
      governed: { ...governed, budget: flakyBudget },
      store,
      transport: {
        async send() {
          sends += 1;
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });
    const first = await notifier.notify(
      sampleNotice({ occurrence: "occ-budget-settle-1" }),
    );
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.failure.code).toBe("budget-unavailable");
      expect(first.failure.requests).toBe(1);
      expect(first.failure.reconciliation?.sent).toBe(true);
    }
    expect(sends).toBe(1);

    // Subsequent call must NOT duplicate the Slack delivery because the receipt was recorded.
    const replay = await notifier.notify(
      sampleNotice({ occurrence: "occ-budget-settle-1" }),
    );
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.value.status).toBe("already-delivered");
    expect(sends).toBe(1);
  });

  test("keeps credentials in links out of the posted text and the stored arguments", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { governed } = setupGoverned();
    const sentTexts: string[] = [];
    const transport: SlackWebhookTransport = {
      async send({ payload }) {
        sentTexts.push(payload.text);
        return {
          kind: "success",
          value: { status: 200, host: "hooks.slack.example" },
        };
      },
    };
    const notifier = createSlackNotifier({
      governed,
      store: createSqliteDeliveryStore(db),
      transport,
    });
    await notifier.notify(
      sampleNotice({
        key: "sample/widgets PR #42 token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        links: {
          pullRequest: "https://example.test/pr/42?token=secret-value&a=1#frag",
          issue: "https://example.test/home/alice/private-notes",
        },
      }),
    );
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).not.toContain("secret-value");
    expect(sentTexts[0]).not.toContain("?token");
    expect(sentTexts[0]).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    expect(sentTexts[0]).toContain("https://example.test/pr/42");
    const stored = db
      .query<{ arguments: string }, []>(
        "SELECT arguments FROM pending_delivery",
      )
      .all()
      .map((row) => row.arguments)
      .join("\n");
    expect(stored).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    expect(stored).not.toContain("secret-value");
  });

  test("stores the receipt of a post Slack accepted as the call ran out of time", async () => {
    const { clock, governed } = setupGoverned();
    let late = 0;
    let posts = 0;
    const notifier = createSlackNotifier({
      governed: {
        ...governed,
        clock: { ...clock, monotonicMs: () => clock.monotonicMs() + late },
      },
      store: createMemoryDeliveryStore(),
      transport: {
        async send() {
          posts += 1;
          late += DEFAULT_NOTIFY_DEADLINE_MS;
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });
    const first = await notifier.notify(sampleNotice());
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.failure.code).toBe("deadline-passed");
      expect(first.failure.requests).toBe(1);
    }
    await clock.advance(3_600_000);
    const replay = await notifier.notify(sampleNotice());
    expect(replay.ok && replay.value.status).toBe("already-delivered");
    expect(posts).toBe(1);
  });

  test("preserves cancelled failure while still storing receipt when caller aborts after Slack accepts", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { governed } = setupGoverned();
    const controller = new AbortController();
    let posts = 0;
    const notifier = createSlackNotifier({
      governed,
      store: createSqliteDeliveryStore(db),
      transport: {
        async send() {
          posts += 1;
          controller.abort();
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });
    const first = await notifier.notify(sampleNotice(), {
      signal: controller.signal,
    });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.failure.code).toBe("cancelled");
      expect(first.failure.requests).toBe(1);
    }
    const replay = await notifier.notify(sampleNotice());
    expect(replay.ok && replay.value.status).toBe("already-delivered");
    expect(posts).toBe(1);
  });

  test("handles oversized link tails, oversized individual links, and oversized keys explicitly", () => {
    const seg = "/widgets.service";
    const link1 = `https://github.com/sample${seg.repeat(11)}/pull/one`;
    const link2 = `https://github.com/sample${seg.repeat(11)}/issues/two`;
    const link3 = `https://dashboard.example/work${seg.repeat(11)}/item/three`;
    // Combined link tail > 500 chars: keeps fitting whole links instead of dropping all of them.
    const multiLink = renderReadOnlySlackNotice(
      sampleNotice({
        summary: "s".repeat(5_000),
        decisions: [],
        acts: [],
        links: { pullRequest: link1, issue: link2, dashboard: link3 },
      }),
    );
    expect(multiLink.ok).toBe(true);
    if (multiLink.ok) {
      expect(multiLink.value.text.length).toBeLessThanOrEqual(SLACK_MAX_TEXT);
      expect(multiLink.value.text).toContain(link1);
      expect(multiLink.value.text).toContain(link2);
      expect(multiLink.value.text).not.toContain(link3);
    }

    // Oversized individual link (> 500 chars) is skipped whole without slicing or dropping shorter links.
    const hugeLink = `https://github.com/sample${seg.repeat(35)}/pull/big`;
    const shortLink = "https://github.com/sample/widgets/issues/42";
    const mixedLinks = renderReadOnlySlackNotice(
      sampleNotice({
        summary: "s".repeat(5_000),
        decisions: [],
        acts: [],
        links: { pullRequest: hugeLink, issue: shortLink },
      }),
    );
    expect(mixedLinks.ok).toBe(true);
    if (mixedLinks.ok) {
      expect(mixedLinks.value.text.length).toBeLessThanOrEqual(SLACK_MAX_TEXT);
      expect(mixedLinks.value.text).not.toContain(hugeLink.slice(0, 100));
      expect(mixedLinks.value.text).toContain(shortLink);
    }

    // Long key (3600 chars) + 400-char link: key line stays intact instead of being sliced.
    const longKey = `key-${"k".repeat(3_596)}`;
    const mediumLink = `https://github.com/sample${seg.repeat(23)}/pull/four`;
    const preservedKey = renderReadOnlySlackNotice(
      sampleNotice({
        key: longKey,
        summary: "s".repeat(500),
        decisions: [],
        acts: [],
        links: { pullRequest: mediumLink },
      }),
    );
    expect(preservedKey.ok).toBe(true);
    if (preservedKey.ok) {
      expect(preservedKey.value.text.length).toBeLessThanOrEqual(
        SLACK_MAX_TEXT,
      );
      expect(preservedKey.value.text.startsWith(longKey)).toBe(true);
    }

    // Oversized key (> SLACK_MAX_TEXT) with surrogate pairs is truncated cleanly while preserving short link.
    const oversizedKey = `🦊`.repeat(2_200);
    const hugeKey = renderReadOnlySlackNotice(
      sampleNotice({
        key: oversizedKey,
        summary: "summary",
        decisions: [],
        acts: [],
        links: { pullRequest: shortLink },
      }),
    );
    expect(hugeKey.ok).toBe(true);
    if (hugeKey.ok) {
      expect(hugeKey.value.text.length).toBeLessThanOrEqual(SLACK_MAX_TEXT);
      expect(hugeKey.value.text.isWellFormed()).toBe(true);
      expect(hugeKey.value.text).toContain(shortLink);
    }
  });

  test("marks sent attempt before POST so a crash before recordReceipt never duplicates delivery", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { clock, governed } = setupGoverned();
    const store = createSqliteDeliveryStore(db);
    let sends = 0;
    let crashedBytes: Uint8Array | undefined;
    // Simulate a process that sends the POST and crashes before recordReceipt runs:
    // snapshot the database bytes right as Slack accepts the POST.
    const crashingNotifier = createSlackNotifier({
      governed,
      store,
      transport: {
        async send() {
          sends += 1;
          crashedBytes = db.serialize();
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });
    const sent = await crashingNotifier.notify(sampleNotice());
    expect(sent.ok).toBe(true);
    expect(crashedBytes).toBeDefined();
    if (crashedBytes === undefined) return;

    // Open the database exactly as it stood on disk when the process crashed right after Slack accepted.
    using recoveredDb = Database.deserialize(crashedBytes);
    const recoveredStore = createSqliteDeliveryStore(recoveredDb);
    const recoveredGov = setupGoverned();
    const restartedNotifier = createSlackNotifier({
      governed: recoveredGov.governed,
      store: recoveredStore,
      transport: {
        async send() {
          sends += 1;
          return {
            kind: "success",
            value: { status: 200, host: "hooks.slack.example" },
          };
        },
      },
    });

    // While the in-flight lease is active, a concurrent caller defers with rate-limited.
    const duringLease = await restartedNotifier.notify(sampleNotice());
    expect(duringLease.ok).toBe(false);
    if (!duringLease.ok) {
      expect(duringLease.failure.code).toBe("rate-limited");
      expect(duringLease.failure.requests).toBe(0);
    }

    // After the in-flight lease expires, recovery treats the crashed post as uncertain and never re-sends.
    await recoveredGov.clock.advance(DEFAULT_NOTIFY_DEADLINE_MS + 10_000);
    const due = await recoveredStore.listDue(recoveredGov.clock.wallMs(), 10);
    expect(due.ok && due.value.length).toBe(0);

    const afterCrash = await restartedNotifier.notify(sampleNotice());
    expect(afterCrash.ok).toBe(false);
    if (!afterCrash.ok) {
      expect(afterCrash.failure.code).toBe("dependency-unavailable");
      expect(afterCrash.failure.requests).toBe(0);
    }
    expect(sends).toBe(1);
    expect(clock.wallMs()).toBeGreaterThan(0);
  });

  test("never re-sends a post whose outcome is unknown, and paces a zero retry delay", async () => {
    using db = new Database(":memory:");
    migrateHub(db);
    const { clock, governed } = setupGoverned();
    let calls = 0;
    const transport: SlackWebhookTransport = {
      async send() {
        calls += 1;
        return {
          kind: "remote-failure",
          cause: "unreachable",
          exhausted: true,
        };
      },
    };
    const store = createSqliteDeliveryStore(db);
    const notifier = createSlackNotifier({
      governed,
      store,
      transport,
      retryDelayMs: 0,
    });
    const first = await notifier.notify(sampleNotice());
    expect(first.ok).toBe(false);
    expect(calls).toBe(1);
    await clock.advance(3_600_000);
    await governed.store.transact(DESTINATION, (current) => ({
      next: { ...current, state: "closed", nextProbeAtMs: null, cause: null },
      answer: null,
    }));
    const second = await notifier.notify(sampleNotice());
    expect(second.ok).toBe(false);
    expect(calls).toBe(1);
    const due = await store.listDue(clock.wallMs(), 10);
    expect(due.ok && due.value.length).toBe(0);
  });
});
