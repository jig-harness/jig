// The installed Hub reads its own repository from GitHub and another one
// from a private connector. The viewer's grant bounds both pages and detail.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHubTransport } from "../../packages/integration/src/hub-transport.ts";
import type { WorkListReply } from "../../packages/protocol/src/contract/entry.ts";
import { connectorCalls } from "./hub-connector-fixture.ts";
import { FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  logIn,
  openSources,
  pullDelivery,
  readHub,
  REPO_PARTITION,
  sourcesConfig,
  until,
} from "./hub-sources-fixture.ts";
import { frame } from "./hub-viewer-requests.ts";

const NATIVE = "example-owner/sample";
const PRIVATE = {
  sourceInstanceId: "forge.example",
  repositoryId: "2001",
  name: "example-owner/private",
};
const NATIVE_WORK = "pull:github.com:1001:7";
const connectorWork = (number: number) =>
  `pull:${PRIVATE.sourceInstanceId}:${PRIVATE.repositoryId}:${number}`;

function reader(feed: string, identity: string) {
  return async (kind: "list" | "show" | "rounds", payload: object) => {
    const { status, bytes } = await sendRequest(new URL(feed), {
      path: `/feed/work/${kind}`,
      headers: [
        ["content-type", "application/json"],
        ["x-jig-front-secret", FRONT_SECRET],
        ["x-jig-viewer", identity],
      ],
      body: JSON.stringify(frame(`work.${kind}`, payload)),
    });
    return { status, message: JSON.parse(bytes.toString()) };
  };
}

async function expectPages(read: ReturnType<typeof reader>, ids: string[]) {
  const found: string[] = [];
  let pageCursor: string | undefined;
  for (let count = 0; count < ids.length; count++) {
    const response = await read("list", {
      filter: { group: "pulls", workScope: "everyone", query: "sample" },
      limit: 1,
      pageCursor,
    });
    expect(response).toMatchObject({
      status: 200,
      message: { kind: "work.list" },
    });
    const { items, page, groupCounts } = (response.message as WorkListReply)
      .payload;
    expect(items).toHaveLength(1);
    expect(page.totalEstimate).toBe(ids.length);
    expect(groupCounts?.pulls).toBe(ids.length);
    expect(page.hasMore).toBe(count + 1 < ids.length);
    if (page.hasMore) assert(page.nextCursor);
    else expect(page.nextCursor).toBeNull();
    pageCursor = page.nextCursor ?? undefined;
    found.push(...items.map(({ workId }) => workId));
  }
  expect(found.sort()).toEqual([...ids].sort());
}

test("installed work reads page through connector and native work within each viewer grant", async () => {
  await withProgram(async ({ cwd, config, run, serve, enrollment, clock }) => {
    await using apis = await openSources(config.instanceId);
    const frontSecretFile = join(cwd, "front-secret");
    writeFileSync(frontSecretFile, FRONT_SECRET, { mode: 0o600 });
    const overrides = {
      ...logIn(config),
      sources: sourcesConfig(cwd, apis.registry),
      connectors: { repositories: [PRIVATE] },
      authMode: "both",
      frontSecretFile,
    };
    run("provision", overrides);
    clock.set(-360_000);
    await serve(
      async ({ feed, host, webhooks }) => {
        clock.set(0);
        const programs = enrollment(host);
        const { hostId } = await programs.join({
          role: "integration",
          label: "connector",
          scope: {
            repositories: [],
            queues: [],
            sourceBindings: [
              {
                sourceInstanceId: PRIVATE.sourceInstanceId,
                scope: PRIVATE.name,
                factFamilies: ["forge"],
              },
            ],
          },
        });
        const connector = connectorCalls(
          "private-work",
          createHubTransport({
            enrollmentFile: programs.enrollmentFile,
            target: { hubInstanceId: config.instanceId, credentialId: hostId },
            now: clock.now,
          }),
        );
        expect(
          await connector.call("forge.observed", {
            observations: [7, 8].map((prNumber) => ({
              sourceInstanceId: PRIVATE.sourceInstanceId,
              repo: PRIVATE.name,
              prNumber,
              sourceRevision: 1,
              observedAtMs: clock.now(),
              headSha: "a".repeat(40),
              baseSha: "b".repeat(40),
              mergeableState: "clean",
              unresolvedThreadCount: 0,
              title: `Add private sample ${prNumber}`,
            })),
          }),
        ).toMatchObject({
          kind: "intake.accepted",
          payload: { acceptedCount: 2 },
        });

        const deliver = await sendRequest(new URL(webhooks), {
          path: "/webhooks/github",
          ...pullDelivery({ action: "opened" }),
        });
        expect(deliver.status).toBe(202);
        const native = await until("native pull", () =>
          readHub(
            config.databasePath,
            (db) =>
              db
                .query(
                  "SELECT repo FROM source_item WHERE p=? AND item='[\"pull\",7]' AND title='Add a sample'",
                )
                .get(REPO_PARTITION) ?? undefined,
          ),
        );
        expect(native).toEqual({ repo: "1001" });

        for (const [identity, repositories] of [
          ["alice@example.com", [NATIVE, PRIVATE.name]],
          ["bob@example.com", [PRIVATE.name]],
          ["carol@example.com", [NATIVE]],
        ] as const) {
          const scopeFile = "work-viewer.json";
          writeFileSync(
            join(cwd, scopeFile),
            JSON.stringify({ capabilities: ["work.read"], repositories }),
          );
          expect(
            await programs.administer([
              "allow",
              `front:${identity}`,
              "--scope",
              scopeFile,
            ]),
          ).toMatchObject({ status: "active" });
        }

        const alice = reader(feed, "alice@example.com");
        expect(await alice("show", { workId: connectorWork(7) })).toMatchObject(
          {
            status: 200,
            message: {
              payload: {
                row: {
                  workId: connectorWork(7),
                  repoId: PRIVATE.name,
                  title: "Add private sample 7",
                },
              },
            },
          },
        );
        expect(await alice("show", { workId: NATIVE_WORK })).toMatchObject({
          status: 200,
          message: {
            payload: { row: { workId: NATIVE_WORK, repoId: NATIVE } },
          },
        });
        expect(
          await alice("rounds", { workId: connectorWork(7) }),
        ).toMatchObject({
          status: 403,
          message: { payload: { code: "outside-scope" } },
        });
        await expectPages(alice, [
          NATIVE_WORK,
          connectorWork(7),
          connectorWork(8),
        ]);
        const bob = reader(feed, "bob@example.com");
        expect(await bob("show", { workId: NATIVE_WORK })).toMatchObject({
          status: 404,
        });
        await expectPages(bob, [connectorWork(7), connectorWork(8)]);
        const carol = reader(feed, "carol@example.com");
        expect(await carol("show", { workId: connectorWork(7) })).toMatchObject(
          {
            status: 404,
          },
        );
        await expectPages(carol, [NATIVE_WORK]);
      },
      { ...apis.start, overrides },
    );
  });
}, 90_000);
