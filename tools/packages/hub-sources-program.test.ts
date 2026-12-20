// Scope: the intake as the installed Hub runs it: its configuration and secret
// files, raw deliveries on the webhooks listener, and the governed reads they
// lead to. The package suites cover each rule; this proves the program has them.
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, writeFileSync } from "node:fs";
import type { Delivery } from "./hub-intake-fixture.ts";
import { BASE, replied, written } from "./hub-intake-fixture.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  CREDENTIALS,
  foreignDelivery,
  ISSUE_PARTITION,
  LINEAR_PARTITION,
  openSources,
  pullDelivery,
  readHub,
  REPO_PARTITION,
  SECRETS,
  sourcesConfig,
  teamDelivery,
  until,
} from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

interface Fence {
  readonly p: string;
  readonly target: string;
  readonly latest: number;
}
interface Work {
  readonly source_p: string;
  readonly target: string;
  readonly applied: number;
}

const SKEW_MS = 300_000;
const PULL = '["pull",7]';

test("the installed Hub refuses an unsafe source configuration without quoting it", async () => {
  await withProgram(async ({ cwd, run }) => {
    const sources = sourcesConfig(cwd);
    const { github, linear } = sources;
    const tooLong = "r".repeat(129);
    const [first] = github.webhookSecretFiles;
    const repositories = (change: object) => ({
      ...sources,
      github: {
        ...github,
        repositories: [{ ...github.repositories[0], ...change }],
      },
    });
    const key = {
      ownerId: LOCATION.ownerId,
      keyId: "owner-k1",
      publicKey: "A".repeat(43),
    };
    const keys = (...checkpointKeys: object[]) => ({
      ...sources,
      checkpointKeys,
    });
    for (const refused of [
      { ...sources, unexpected: true },
      keys(),
      keys(key, key),
      keys({ ...key, publicKey: "short" }),
      keys({ ...key, ownerId: "9999" }),
      keys({ ...key, unexpected: true }),
      { ...sources, github: undefined, linear: undefined },
      { ...sources, registries: [] },
      { ...sources, registryTokenFile: "relative" },
      repositories({ repositoryId: tooLong }),
      repositories({ ownerId: tooLong }),
      repositories({ name: "../other" }),
      { ...sources, linear: { ...linear, teamIds: [tooLong] } },
      { ...sources, linear: { ...linear, organizationId: tooLong } },
      { ...sources, linear: { ...linear, teamIds: ["team-1", "team-1"] } },
      { ...sources, github: { ...github, webhookSecretFiles: [] } },
      {
        ...sources,
        github: {
          ...github,
          webhookSecretFiles: [first, `${first}-b`, `${first}-c`],
        },
      },
      { ...sources, github: { ...github, callsPerHour: 0 } },
      { ...sources, github: { ...github, appTokenFile: "relative" } },
    ]) {
      run("provision", { sources: refused }, "invalid-configuration");
      run("start", { sources: refused }, "invalid-configuration");
    }
    // The longest ID the contract carries is taken. Provisioning opens none of
    // the files the sources name.
    const longest = repositories({ repositoryId: "r".repeat(128) });
    run("provision", {
      sources: {
        ...longest,
        checkpointKeys: [key],
        registryTokenFile: `${cwd}/absent`,
      },
    });
    run("start", { sources: longest }, "recovery-unavailable");
  });
}, 60_000);

test("source secret files that others can read, or that hold no usable secret, are refused at start", async () => {
  await withProgram(async ({ cwd, run }) => {
    const sources = sourcesConfig(cwd);
    run("provision", { sources });
    const webhooks = [
      ...sources.github.webhookSecretFiles,
      ...sources.linear.webhookSecretFiles,
    ];
    const tokens = [
      sources.registryTokenFile,
      sources.github.tokenFile,
      sources.linear.tokenFile,
    ];
    for (const file of [...webhooks, ...tokens])
      for (const mode of [0o640, 0o604, 0o620]) {
        chmodSync(file, mode);
        run("start", { sources }, "insecure-secret-file");
        chmodSync(file, 0o600);
      }
    for (const [file, text] of [
      [webhooks[0], ""],
      [webhooks[0], "private-marker"],
      [tokens[0], "private-marker and more"],
    ] as const) {
      if (file === undefined) continue;
      writeFileSync(file, text);
      run("start", { sources }, "invalid-configuration");
      writeFileSync(file, "example-secret-long-enough");
    }
    run("start", { sources }, "recovery-unavailable");
  });
}, 60_000);

/** The newest gap of one target, as the reads left it. */
const gapOf = (partition: string, target: string) => (db: Database) => {
  const row = db
    .query(
      `SELECT body FROM event_record WHERE p=? AND family='coverage-gap'
       AND entity=? ORDER BY revision DESC LIMIT 1`,
    )
    .get(partition, target) as { body: string } | null;
  return row === null ? undefined : JSON.parse(row.body);
};

/** The facts of both items, once a trusted read has confirmed each. */
const facts = (db: Database) => {
  const rows = db
    .query(
      `SELECT p,item,source_kind,source_state,title,author,head_sha,presence
       FROM source_item WHERE p IN (?,?) ORDER BY p`,
    )
    .all(REPO_PARTITION, LINEAR_PARTITION);
  return rows.length === 2 && rows;
};

const caughtUp = (db: Database) => {
  const { fences, work } = written(db);
  return (
    JSON.stringify(
      (fences as Fence[]).map(({ p, target, latest }) => [p, target, latest]),
    ) ===
    JSON.stringify(
      (work as Work[]).map((row) => [row.source_p, row.target, row.applied]),
    )
  );
};

const partitions = (db: Database) =>
  (db.query("SELECT p FROM partition_head").all() as { p: string }[]).map(
    ({ p }) => p,
  );

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
test.skipIf(!postgres)(
  "take signed deliveries on the installed Hub, read their items and hold what it cannot read",
  async () => {
    await withProgram(async ({ cwd, config, run, serve }) => {
      await using apis = await openSources(config.instanceId);
      const sources = sourcesConfig(cwd, apis.registry);
      const { github, linear } = sources;
      const anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run("provision", { sources });
      const read = <Value>(check: (db: Database) => Value) =>
        readHub(config.databasePath, check);
      const start = { ...apis.start, overrides: { sources } };
      const sender =
        (webhooks: string) =>
        async (source: "github" | "linear", delivery: Delivery) =>
          replied(
            await sendRequest(new URL(webhooks), {
              path: `/webhooks/${source}`,
              ...delivery,
            }),
          );

      let known: unknown[] = [];
      const first = await serve(
        async ({ webhooks }) => {
          const send = sender(webhooks);
          await until("the bound partitions", () =>
            read((db) =>
              [REPO_PARTITION, ISSUE_PARTITION, LINEAR_PARTITION].every((p) =>
                partitions(db).includes(p),
              ),
            ),
          );

          // Nothing that proves nothing is kept.
          const signed = pullDelivery();
          const signature = signed.headers[0] ?? ["", ""];
          const tracker = teamDelivery();
          const now = Temporal.Now.instant().epochMilliseconds;
          const unauthorized = { status: 401, result: "unauthorized" };
          const refusals: [
            "github" | "linear",
            Delivery,
            { status: number; result: string },
          ][] = [
            ["github", pullDelivery({}, "another-secret"), unauthorized],
            [
              "github",
              {
                ...signed,
                body: JSON.stringify(JSON.parse(signed.body), null, 2),
              },
              unauthorized,
            ],
            ["github", { ...signed, body: "{not json" }, unauthorized],
            [
              "github",
              { ...signed, headers: [signature, ...signed.headers] },
              { status: 400, result: "invalid-request" },
            ],
            [
              "github",
              {
                headers: [
                  ...signed.headers,
                  ["Content-Length", String(25 * 1024 * 1024 + 1)],
                ],
              },
              { status: 413, result: "payload-too-large" },
            ],
            ["linear", teamDelivery({}, "another-secret"), unauthorized],
            [
              "linear",
              {
                ...tracker,
                body: JSON.stringify(JSON.parse(tracker.body), null, 1),
              },
              unauthorized,
            ],
            [
              "linear",
              teamDelivery({ webhookTimestamp: now - SKEW_MS - 1_000 }),
              unauthorized,
            ],
            [
              "linear",
              teamDelivery({ webhookTimestamp: now + SKEW_MS + 60_000 }),
              unauthorized,
            ],
          ];
          for (const [source, delivery, reply] of refusals)
            expect(await send(source, delivery)).toEqual(reply);
          // Nor is a signed delivery of a repository this Hub does not read.
          expect(await send("github", foreignDelivery())).toEqual(unauthorized);
          // A Linear event for an unconfigured team in the configured org is
          // ignored with 200 so Linear keeps a workspace-wide webhook enabled.
          expect(
            await send(
              "linear",
              teamDelivery({
                data: {
                  id: "issue-other",
                  teamId: "unconfigured-team",
                  identifier: "OTH-1",
                  updatedAt: "2026-12-16T10:00:00.000Z",
                },
              }),
            ),
          ).toEqual({ status: 200, result: "ignored" });
          expect(read(written).deliveries).toEqual([]);

          // Every other path and method on the listener stays closed.
          for (const [method, path] of [
            ["GET", "/webhooks/github"],
            ["POST", "/webhooks/other"],
            ["GET", "/"],
          ] as const) {
            const other = await sendRequest(new URL(webhooks), {
              method,
              path,
            });
            expect(other.status).toBeGreaterThanOrEqual(400);
          }

          // Once, again, and with an older event last: two events.
          const earlier = pullDelivery({ action: "opened", before: BASE });
          for (const [delivery, reply] of [
            [signed, { status: 202, result: "recorded" }],
            [signed, { status: 200, result: "duplicate" }],
            [earlier, { status: 202, result: "recorded" }],
            [signed, { status: 200, result: "duplicate" }],
          ] as const)
            expect(await send("github", delivery)).toEqual(reply);
          expect(await send("linear", tracker)).toEqual({
            status: 200,
            result: "recorded",
          });
          const kept = read(written);
          expect(kept.deliveries).toHaveLength(3);
          known = await until("the facts of both items", () => read(facts));
          expect(known).toMatchObject([
            { p: REPO_PARTITION, title: "Add a sample" },
            { p: LINEAR_PARTITION, title: "Sample issue" },
          ]);
        },
        { ...start, crash: true },
      );

      // The crash lost nothing, and the sender's repeat changes nothing. Both
      // secrets of a rotation work.
      const second = await serve(async ({ webhooks }) => {
        const send = sender(webhooks);
        // The work partition knows every target up to its newest event.
        await until("the work partition to catch up", () => read(caughtUp));
        expect(await send("github", pullDelivery())).toEqual({
          status: 200,
          result: "duplicate",
        });
        for (const [source, delivery, status] of [
          ["github", pullDelivery({ action: "old" }, SECRETS.github[1]), 202],
          ["linear", teamDelivery({ action: "old" }, SECRETS.linear[1]), 200],
        ] as const)
          expect(await send(source, delivery)).toEqual({
            status,
            result: "recorded",
          });
      }, start);

      // The rotation is over, and the hour's reads are spent on the scans.
      const spent = {
        ...sources,
        github: {
          ...github,
          callsPerHour: 1,
          webhookSecretFiles: github.webhookSecretFiles.slice(0, 1),
        },
        linear: {
          ...linear,
          webhookSecretFiles: linear.webhookSecretFiles.slice(0, 1),
        },
      };
      let before = apis.asked.length;
      const third = await serve(
        async ({ webhooks }) => {
          const send = sender(webhooks);
          for (const [source, delivery] of [
            ["github", pullDelivery({ action: "a" }, SECRETS.github[1])],
            ["linear", teamDelivery({ action: "a" }, SECRETS.linear[1])],
          ] as const)
            expect(await send(source, delivery)).toEqual({
              status: 401,
              result: "unauthorized",
            });
          await until("the one read of this hour", () =>
            apis.asked.slice(before).some((name) => !name.includes("Linear")),
          );
          expect(
            await send("github", pullDelivery({ action: "labeled" })),
          ).toEqual({ status: 202, result: "recorded" });
          const gap = await until("the gap of a spent budget", () => {
            const found = read(gapOf(REPO_PARTITION, PULL));
            return found?.reason === "budget-exhausted" && found;
          });
          expect(gap).toMatchObject({ status: "open" });
          expect(gap.holdUntilAtMs).toBeGreaterThan(
            Temporal.Now.instant().epochMilliseconds,
          );
          // Repeats, an older event, the crash and the spent budget left the
          // facts as they were.
          expect(read(facts)).toEqual(known);
        },
        { ...apis.start, overrides: { sources: spent } },
      );

      // A source that is down opens the breaker. The read behind it sends
      // nothing and leaves its gap.
      apis.state.down = true;
      before = apis.asked.length;
      const fourth = await serve(async ({ webhooks }) => {
        const send = sender(webhooks);
        await until(
          "a read that met the outage",
          () => apis.asked.length > before,
        );
        expect(
          await send("github", pullDelivery({ action: "reopened" })),
        ).toEqual({ status: 202, result: "recorded" });
        const gap = await until("the gap of an open breaker", () => {
          const found = read(gapOf(REPO_PARTITION, PULL));
          return found?.reason === "breaker-open" && found;
        });
        expect(gap).toMatchObject({ status: "open" });
        expect(gap.holdUntilAtMs).toBeGreaterThan(
          Temporal.Now.instant().epochMilliseconds,
        );
      }, start);

      const logs = JSON.stringify([first, second, third, fourth]);
      expect(logs).toContain('"event":"hub.webhook.refused"');
      for (const credential of CREDENTIALS)
        expect(logs).not.toContain(credential);
      expect(apis.registry.fake.defects).toEqual([]);
    });
  },
  180_000,
);
