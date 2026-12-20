// Scope: the intake as the installed Hub runs it: its configuration and secret
// files, raw deliveries on the webhooks listener, and the governed reads they
// lead to. The package suites cover each rule; this proves the program has them.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPackage } from "./build-package.ts";
import type { Delivery } from "./hub-intake-fixture.ts";
import { BASE, replied, written } from "./hub-intake-fixture.ts";
import {
  expectSpawnExited,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import { readBatch } from "../../packages/harness/src/hub/watch-batch.ts";
import { installEnv } from "./artifact-check.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  CREDENTIALS,
  foreignDelivery,
  issueDelivery,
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
import { frame } from "./hub-viewer-requests.ts";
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
      { ...sources, github: { ...github, pickupLabel: " pickup" } },
      { ...sources, github: { ...github, pickupLabel: "jig:hold" } },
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
        github: { ...longest.github, pickupLabel: "ready for pickup" },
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

/** Each line of a running command's output, as it comes. */
async function* jsonLines(output: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of output) {
    text += decoder.decode(chunk, { stream: true });
    const lines = text.split("\n");
    text = lines.pop() ?? "";
    for (const line of lines) yield JSON.parse(line);
  }
}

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
          const otherTeam = teamDelivery({
            data: { id: "another-issue", teamId: "another-team" },
          });
          expect(await send("linear", otherTeam)).toEqual({
            status: 200,
            result: "ignored",
          });
          expect(
            await send(
              "linear",
              teamDelivery({ organizationId: "another-organization" }),
            ),
          ).toEqual(unauthorized);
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
      for (const credential of CREDENTIALS)
        expect(logs).not.toContain(credential);
      expect(apis.registry.fake.defects).toEqual([]);
    });
  },
  180_000,
);

test.skipIf(!postgres)(
  "read the bound repository's work with the installed client and no host",
  async () => {
    await withProgram(
      async ({ cwd, config, run, serve, enrollment, clock }) => {
        await using apis = await openSources(config.instanceId);
        // This reads the work that a delivery made known.
        apis.openPulls([]);
        const overrides = { sources: sourcesConfig(cwd, apis.registry) };
        const anchor = await provisionAnchor(postgres ?? "");
        writeFileSync(config.recoveryUrlFile, anchor.writer);
        writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
        run("provision", overrides);
        const root = join(import.meta.dirname, "../..");
        await buildPackage(root, "packages/harness", join(cwd, "harness"));
        const start = { ...apis.start, overrides };
        let poll: ReturnType<typeof readBatch> | undefined;
        // A new Hub admits no viewer for six minutes, so they pass first.
        clock.set(-360_000);
        await serve(() => Promise.resolve(), start);
        clock.set(0);

        await serve(async ({ feed, host, webhooks }) => {
          const { administer } = enrollment(host);
          const viewer = "front:alice@example.com";
          writeFileSync(
            join(cwd, "reader.json"),
            JSON.stringify({
              capabilities: ["work.read"],
              repositories: ["example-owner/sample"],
            }),
          );
          const tokenOf = async (person: string) => {
            await administer(["allow", person, "--scope", "reader.json"]);
            const issued = ["token", person, "--class", "human-cli"];
            return (await administer(issued)).token;
          };
          const token = await tokenOf(viewer);
          const open = (...args: string[]) =>
            Bun.spawn(
              [
                process.execPath,
                "--no-install",
                "--no-env-file",
                "harness/main.js",
                "hub",
                ...args,
              ],
              {
                cwd,
                env: {
                  ...installEnv(cwd, join(cwd, "denied.log")),
                  JIG_HUB_URL: new URL(feed).origin,
                  JIG_HUB_TOKEN: token,
                },
                stdout: "pipe",
                stderr: "pipe",
                timeout: 60_000,
              },
            );
          const jig = async (...args: string[]) => {
            const child = open(...args, "--json");
            const [stdout, stderr, exitCode] = await Promise.all([
              child.stdout.text(),
              child.stderr.text(),
              child.exited,
            ]);
            const ended = { exitCode, stdout, stderr };
            return { ...ended, reply: JSON.parse(stdout || "null") };
          };
          const issueId = "issue:github.com:1001:12";
          const pullId = "pull:github.com:1001:7";
          await until("the bound partitions", () =>
            readHub(config.databasePath, (db) =>
              [REPO_PARTITION, ISSUE_PARTITION].every((p) =>
                partitions(db).includes(p),
              ),
            ),
          );
          const send = async (delivery: Delivery) =>
            replied(
              await sendRequest(new URL(webhooks), {
                path: "/webhooks/github",
                ...delivery,
              }),
            );
          for (const delivery of [pullDelivery(), issueDelivery()])
            expect(await send(delivery)).toEqual({
              status: 202,
              result: "recorded",
            });
          await until("both items", () =>
            readHub(config.databasePath, (db) => {
              const rows = db
                .query(
                  "SELECT 1 FROM source_item WHERE p IN (?,?) AND title IS NOT NULL",
                )
                .all(REPO_PARTITION, ISSUE_PARTITION);
              return rows.length === 2;
            }),
          );
          const revision = (partition: string) =>
            readHub(config.databasePath, (db) =>
              db
                .query("SELECT evidence_rev FROM source_item WHERE p=?")
                .values(partition),
            )[0]?.[0];

          expect(await administer(["hosts"])).toEqual([]);
          const issue = await jig("work", "show", issueId);
          expect(issue).toMatchObject({
            exitCode: 0,
            reply: {
              kind: "work.show",
              payload: {
                row: {
                  workId: issueId,
                  repoId: "example-owner/sample",
                  title: "Sample issue",
                  state: "waiting",
                  updatedAtMs: Date.parse("2026-12-16T10:00:00Z"),
                  evidenceRevision: revision(ISSUE_PARTITION),
                },
                activeAttempt: null,
              },
            },
          });
          expect(await jig("work", "show", pullId)).toMatchObject({
            exitCode: 0,
            reply: {
              payload: {
                row: {
                  prNumber: 7,
                  title: "Add a sample",
                  additions: 12,
                  deletions: 3,
                  pullLabels: ["ready"],
                  evidenceRevision: revision(REPO_PARTITION),
                },
                approvalHistory: {
                  baseRef: "main",
                  forgeDecision: "review-required",
                },
              },
            },
          });
          const { reply } = await jig("work", "list", "--limit", "10");
          expect(
            reply.payload.items.map((row: { workId: string }) => row.workId),
          ).toEqual([issueId, pullId]);

          // A watch shows both items, and then a change as the source tells it.
          await using watch = open(
            ...["watch", "--repo", "example-owner/sample", "--jsonl"],
          );
          const records = jsonLines(watch.stdout);
          const next = async () => (await records.next()).value;
          const shown = await next();
          expect(shown).toMatchObject({ kind: "watch.snapshot" });
          expect(
            shown.payload.rows.map((row: { workId: string }) => row.workId),
          ).toEqual([issueId, pullId]);
          apis.state.issue = {
            title: "Renamed issue",
            updatedAt: "2026-12-16T11:00:00Z",
          };
          expect(await send(issueDelivery("2026-12-16T11:00:00Z"))).toEqual({
            status: 202,
            result: "recorded",
          });
          expect(await next()).toMatchObject({
            kind: "watch.batch",
            payload: {
              updates: [{ workId: issueId, title: "Renamed issue" }],
              removals: [],
            },
          });

          // Another person's poll still waits for news when the Hub stops.
          const other = connectHub(
            {
              JIG_HUB_URL: new URL(feed).origin,
              JIG_HUB_TOKEN: await tokenOf("front:bob@example.com"),
            },
            new AbortController().signal,
          );
          assert("client" in other);
          await other.client.hello();
          const held = await other.client.call(
            "viewer.snapshot",
            frame("viewer.snapshot", { views: ["work"] }),
          );
          assert(held.ok);
          poll = readBatch(other.client, held.reply.payload.cursor);

          const absent = await jig("work", "show", "issue:github.com:1001:99");
          expect(absent.reply.payload.code).toBe("not-found");
          await administer(["revoke", "viewer", viewer]);
          const ended = await jig("work", "show", issueId);
          expectSpawnExitNot(ended, 0, "jig hub work show");
          expect(ended.reply.payload.code).toBe("token-revoked");
          await expectSpawnExited(watch, 3, "jig hub watch");
        }, start);
        expect(await poll).toMatchObject({
          ok: false,
          error: { payload: { code: "recovery-paused" } },
        });
      },
    );
  },
  180_000,
);

/** GitHub accepts a redelivery request before sending the signed webhook. The
 * test controls when the attempt becomes visible in the API. */
function appDeliveryLog(now: () => number) {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const entries: {
    id: number;
    guid: string;
    delivered_at: string;
    redelivery: boolean;
    status_code: number;
    repository_id: number | null;
    delivery: Delivery;
  }[] = [];
  const posts: number[] = [];
  const pages: string[] = [];
  let sent = 0;
  let holdPosts = false;
  function add(
    delivery: Delivery,
    status: number,
    original?: (typeof entries)[number],
    repositoryId: number | null = 1001,
  ) {
    const id = entries.length + 1;
    entries.push({
      id,
      guid: original?.guid ?? `delivery-${id}`,
      delivery,
      delivered_at: Temporal.Instant.fromEpochMilliseconds(now()).toString(),
      redelivery: original !== undefined,
      status_code: status,
      repository_id: repositoryId,
    });
  }
  return {
    add,
    posts,
    pages,
    holdRetries() {
      holdPosts = true;
    },
    key: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
    answer(request: Request) {
      const [header, claims, proof] = (
        request.headers.get("authorization") ?? ""
      )
        .slice(7)
        .split(".");
      if (
        !header ||
        !claims ||
        !proof ||
        !verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          keys.publicKey,
          Buffer.from(proof, "base64url"),
        )
      )
        return new Response(null, { status: 401 });
      const { iss, iat, exp } = JSON.parse(
        Buffer.from(claims, "base64url").toString(),
      );
      if (iss !== "42" || iat * 1000 > now() || exp * 1000 < now())
        return new Response(null, { status: 401 });
      const url = new URL(request.url);
      if (request.method === "POST") {
        if (holdPosts)
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "3600" },
          });
        const id = Number(url.pathname.split("/").at(-2));
        if (!entries[id - 1]) return new Response(null, { status: 404 });
        posts.push(id);
        return new Response(null, { status: 202 });
      }
      pages.push(url.search);
      const after = Number(url.searchParams.get("cursor") ?? Infinity);
      const visible = entries
        .filter(
          ({ id, delivered_at }) =>
            id < after &&
            Date.parse(delivered_at) >= now() - 3 * 24 * 3_600_000,
        )
        .reverse();
      const page = visible.slice(0, 30);
      const headers =
        visible.length <= page.length
          ? {}
          : {
              link: `<https://api.github.com/app/hook/deliveries?cursor=${page.at(-1)?.id}>; rel="next"`,
            };
      return Response.json(
        page.map(({ delivery: _body, ...entry }) => entry),
        { headers },
      );
    },
    dropQueued() {
      sent = posts.length;
    },
    async sendQueued(send: (delivery: Delivery) => Promise<number>) {
      while (sent < posts.length) {
        const original = entries[(posts[sent++] ?? 0) - 1];
        if (!original) throw new Error("Missing GitHub delivery");
        add(original.delivery, await send(original.delivery), original);
      }
    },
  };
}

test.skipIf(!postgres)(
  "installed Hub recovers a GitHub burst, downtime and an interrupted repair",
  async () => {
    await withProgram(async ({ cwd, config, run, serve, clock }) => {
      const gitHub = appDeliveryLog(clock.now);
      await using apis = await openSources(config.instanceId, gitHub.answer);
      const baseSources = sourcesConfig(cwd, apis.registry);
      const privateKeyFile = join(cwd, "app-key");
      writeFileSync(privateKeyFile, gitHub.key, { mode: 0o600 });
      const sources = {
        ...baseSources,
        github: { ...baseSources.github, app: { id: "42", privateKeyFile } },
      };
      const anchor = await provisionAnchor(postgres ?? "");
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
      const burst = await serve(async ({ webhooks }) => {
        listener = webhooks;
        await until(
          "first delivery-log checkpoint",
          () =>
            gitHub.pages.length > 0 && (through() ?? 0) > clock.now() - 40_000,
        );
        originalThrough = through() ?? 0;
        const deliveries = [
          replay,
          ...Array.from({ length: 49 }, (_, n) =>
            issueDelivery(
              Temporal.Instant.fromEpochMilliseconds(
                1_800_000_000_000 + n * 1000,
              ).toString(),
            ),
          ),
        ];
        const replies = await Promise.all(
          deliveries.map((delivery) => send(webhooks, delivery)),
        );
        refused = replies.filter((status) => status === 503).length;
        expect(refused).toBeGreaterThan(0);
        for (const [index, delivery] of deliveries.entries())
          gitHub.add(delivery, replies[index] ?? 500);
        gitHub.add(replay, 503, undefined, null);
        gitHub.add(replay, 503, undefined, 9999);
        expect(count()).toBe(50 - refused);
      }, start);
      expect(
        burst.filter(
          ({ event, fields }) =>
            event === "hub.webhook.refused" && fields.code === "hub-busy",
        ),
      ).toHaveLength(refused);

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
        while (count() < 51 && performance.now() < end) {
          await gitHub.sendQueued((delivery) => send(webhooks, delivery));
          await Bun.sleep(50);
        }
        expect(count()).toBe(51);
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
      const anchor = await provisionAnchor(postgres ?? "");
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
