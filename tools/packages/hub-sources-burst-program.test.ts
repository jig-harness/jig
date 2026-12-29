// Scope: the intake of the installed Hub when GitHub delivers more than it
// takes, or while the Hub is down: it finds what it missed in GitHub's delivery
// log, asks for it again within bounds, and otherwise reads the repository.
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { appDeliveryLog } from "./hub-delivery-log-fixture.ts";
import { type Delivery, written } from "./hub-intake-fixture.ts";
import {
  BURST,
  provisionAnchor,
  sendBurst,
  withProgram,
} from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  issueDelivery,
  ISSUE_PARTITION,
  longIssueDeliveries,
  openSources,
  readHub,
  sourcesConfig,
  until,
  webhookHealth,
} from "./hub-sources-fixture.ts";

const PULL = '["pull",7]';

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;

test.skipIf(!postgres)(
  "installed Hub recovers a GitHub burst, downtime and an interrupted repair",
  async () => {
    await withProgram(async (program) => {
      const { cwd, config, run, serve, clock, enrollment } = program;
      const gitHub = appDeliveryLog(clock.now);
      await using apis = await openSources(config.instanceId, gitHub.answer);
      const baseSources = sourcesConfig(cwd, apis.registry);
      const privateKeyFile = join(cwd, "app-key");
      writeFileSync(privateKeyFile, gitHub.key, { mode: 0o600 });
      const sources = {
        ...baseSources,
        github: { ...baseSources.github, app: { id: "42", privateKeyFile } },
      };
      await using anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run("provision", { sources });
      const start = { ...apis.start, overrides: { sources } };
      clock.set(-360_000);
      await serve(async () => {
        expect(gitHub.pages).toEqual([]);
      }, start);
      clock.set(0);
      const read = <Value>(check: (db: Database) => Value) =>
        readHub(config.databasePath, check);
      const count = () => read(written).deliveries.length;
      const through = () =>
        read(
          (db) =>
            db
              .query<{ through: number }, []>(
                "SELECT max(revision) AS through FROM event_record WHERE family='delivery-repair'",
              )
              .get()?.through,
        );
      const send = async (webhooks: string, delivery: Delivery) =>
        (
          await sendRequest(new URL(webhooks), {
            path: "/webhooks/github",
            ...delivery,
          })
        ).status;

      let refused = 0;
      let originalThrough = 0;
      const replay = issueDelivery("2026-12-10T00:00:00Z");
      let listener = "";
      const burst = await serve(async ({ feed, host, webhooks }) => {
        listener = webhooks;
        await until(
          "first delivery-log checkpoint",
          () =>
            gitHub.pages.length > 0 && (through() ?? 0) > clock.now() - 40_000,
        );
        originalThrough = through() ?? 0;
        const deliveries = [replay, ...longIssueDeliveries(BURST - 1)];
        const replies = await sendBurst(anchor.owner, deliveries, (delivery) =>
          send(webhooks, delivery),
        );
        refused = replies.filter((status) => status !== 202).length;
        // Busy, or an upload that a newer one cut off: nothing else is expected.
        expect(new Set([202, 503, 504, ...replies]).size).toBe(3);
        expect(refused).toBeGreaterThan(0);
        for (const [index, delivery] of deliveries.entries())
          gitHub.add(delivery, replies[index] ?? 500);
        gitHub.add(replay, 503, undefined, null);
        gitHub.add(replay, 503, undefined, 9999);
        expect(count()).toBe(BURST - refused);

        const viewer = "front:alice@example.com";
        const { administer } = enrollment(host);
        writeFileSync(
          join(cwd, "health-reader.json"),
          JSON.stringify({
            capabilities: ["work.read", "health.read"],
            repositories: ["example-owner/sample"],
          }),
        );
        await administer(["allow", viewer, "--scope", "health-reader.json"]);
        const { token } = await administer([
          "token",
          viewer,
          "--class",
          "human-cli",
        ]);
        const answer = await webhookHealth(feed, token);
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.bytes.toString())).toMatchObject({
          payload: { health: { webhookRefusals: { total: refused } } },
        });
      }, start);
      const busyLogs = burst.filter(
        ({ event, fields }) =>
          event === "hub.webhook.refused" && fields.code === "hub-busy",
      );
      expect(busyLogs.length).toBeGreaterThan(0);
      expect(busyLogs[0]?.fields).toMatchObject({
        source: "github",
        check: "busy",
      });
      expect(
        new Set(busyLogs.map(({ atMs }) => Math.floor(atMs / 60_000))).size,
      ).toBe(busyLogs.length);

      // Advance the installed program's clock while the service is down. GitHub
      // attempts a real socket delivery and keeps its failure.
      clock.set(3 * 3_600_000);
      const offline = issueDelivery("2026-12-11T00:00:00Z");
      await expect(send(listener, offline)).rejects.toThrow();
      gitHub.add(offline, 0);
      clock.set(3 * 3_600_000 + 60_000);

      await serve(
        async () => {
          await until(
            "a 202 with no delivery outcome",
            () => gitHub.posts.length > 0,
          );
          expect(through()).toBe(originalThrough);
        },
        { ...start, crash: true },
      );
      const sentBeforeKill = gitHub.posts.length;
      await gitHub.sendQueued(async (delivery) => {
        try {
          return await send(listener, delivery);
        } catch {
          return 0;
        }
      });
      clock.set(3 * 3_600_000 + 120_000);
      const title = () =>
        read(
          (db) =>
            db
              .query<{ title: string }, [string]>(
                "SELECT title FROM source_item WHERE p = ? LIMIT 1",
              )
              .get(ISSUE_PARTITION)?.title,
        );
      apis.state.issue = {
        title: "Current GitHub title",
        updatedAt: "2027-01-16T10:00:00Z",
      };
      await serve(async ({ webhooks }) => {
        const end = performance.now() + 25_000;
        while (count() < BURST + 1 && performance.now() < end) {
          await gitHub.sendQueued((delivery) => send(webhooks, delivery));
          await Bun.sleep(50);
        }
        expect(count()).toBe(BURST + 1);
        expect(gitHub.posts.length).toBe(refused + 1 + sentBeforeKill);
        expect(gitHub.pages.some((query) => query.includes("cursor"))).toBe(
          true,
        );
        expect(gitHub.pages.length + gitHub.posts.length).toBeLessThan(75);
        await until(
          "current GitHub title",
          () => title() === "Current GitHub title",
        );
        const before = read(written).deliveries;
        expect(await send(webhooks, replay)).toBe(200);
        expect(read(written).deliveries).toEqual(before);
        expect(title()).toBe("Current GitHub title");
        await until(
          "checkpoint after GitHub confirms the retries",
          () => (through() ?? 0) > originalThrough,
          40_000,
        );
      }, start);

      // Three accepted requests vanish without appearing in GitHub's log.
      // Each Hub start can spend only the unspent attempts for this GUID.
      const lastThrough = through() ?? 0;
      const dropped = gitHub.posts.length;
      gitHub.add(issueDelivery("2026-12-12T00:00:00Z"), 503);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        clock.set(3 * 3_600_000 + 120_000 + attempt * 61_000);
        await serve(
          async () => {
            await until(
              "one further attempt without an outcome",
              () => gitHub.posts.length === dropped + attempt,
            );
            expect(through()).toBe(lastThrough);
          },
          { ...start, crash: true },
        );
        gitHub.dropQueued();
      }
      clock.set(3 * 3_600_000 + 370_000);
      const lostOutcome = await serve(async () => {
        await until(
          "repository read after the exhausted retries",
          () => (through() ?? 0) > lastThrough,
        );
        expect(gitHub.posts.length).toBe(dropped + 3);
      }, start);
      expect(
        lostOutcome.some(
          ({ event, fields }) =>
            event === "hub.source" && fields.fault === "redelivery-failed",
        ),
      ).toBe(true);

      // Nothing in the three-day log covers this gap. A full read must discover
      // facts for both open issues and open pulls using the installed program.
      clock.set(4 * 24 * 3_600_000);
      apis.state.issue = {
        title: "Issue after retention",
        updatedAt: "2027-02-16T10:00:00Z",
      };
      apis.state.pull = {
        title: "Pull after retention",
        updatedAt: "2027-02-16T10:00:00Z",
      };
      const posts = gitHub.posts.length;
      gitHub.add(issueDelivery("2026-12-13T00:00:00Z"), 503);
      clock.set(4 * 24 * 3_600_000 + 61_000);
      const afterGap = await serve(async ({ webhooks }) => {
        await until(
          "a visible retry alongside an expired gap",
          () => gitHub.posts.length > posts,
        );
        expect(
          read(
            (db) =>
              db
                .query(
                  "SELECT title FROM source_item WHERE title IN ('Issue after retention', 'Pull after retention')",
                )
                .all().length,
          ),
        ).toBe(2);
        await gitHub.sendQueued((delivery) => send(webhooks, delivery));
      }, start);
      await serve(async () => {
        await until(
          "checkpoint after full repository read",
          () => (through() ?? 0) > clock.now() - 40_000,
        );
        expect(gitHub.posts.length).toBe(posts + 1);
      }, start);
      expect(
        afterGap.some(
          ({ event, fields }) =>
            event === "hub.source" && fields.fault === "delivery-log-expired",
        ),
      ).toBe(true);

      const beforeHold = through() ?? 0;
      gitHub.add(issueDelivery("2026-12-14T00:00:00Z"), 503);
      gitHub.holdRetries();
      clock.set(4 * 24 * 3_600_000 + 122_000);
      apis.state.pull = {
        title: "Pull recovered during App quota hold",
        updatedAt: "2027-03-16T10:00:00Z",
      };
      const held = await serve(async () => {
        await until("repository read during the App quota hold", () =>
          read(
            (db) =>
              db
                .query(
                  "SELECT 1 FROM source_item WHERE title='Pull recovered during App quota hold'",
                )
                .get() !== null,
          ),
        );
        expect(through()).toBe(beforeHold);
        expect(gitHub.posts.length).toBe(posts + 1);
      }, start);
      expect(
        held.some(
          ({ event, fields }) =>
            event === "hub.source" && fields.fault === "redelivery-unavailable",
        ),
      ).toBe(true);
    });
  },
  150_000,
);

test.skipIf(!postgres)(
  "installed Hub without an App key says so and finds a pull whose delivery was lost",
  async () => {
    await withProgram(async ({ cwd, config, run, serve }) => {
      await using apis = await openSources(config.instanceId);
      // Nobody can read pull 6: its answer is about another one.
      apis.openPulls([6, 7]);
      const sources = sourcesConfig(cwd, apis.registry);
      await using anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run("provision", { sources });
      const rows = await serve(
        async () => {
          await until("the pull that no delivery named", () =>
            readHub(
              config.databasePath,
              (db) =>
                db
                  .query("SELECT 1 FROM source_item WHERE item = ?")
                  .get(PULL) !== null,
            ),
          );
        },
        { ...apis.start, overrides: { sources } },
      );
      expect(
        rows.filter(({ event }) => event === "hub.delivery-repair"),
      ).toMatchObject([{ fields: { state: "off" } }]);
    });
  },
  60_000,
);
