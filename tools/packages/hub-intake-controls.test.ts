// Scope: webhook refusal counting and logging without bodies, fast acceptance
// of newly bound sources at cutover size (100 sources), Linear handling of
// unconfigured teams, and optional GitHub appTokenFile validation.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { createBoundedLogger } from "../../packages/hub/src/core/logger.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import { createBindingScope } from "../../packages/hub/src/intake/index.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  readSources,
  readSourceSecrets,
} from "../../packages/hub/src/program/sources-config.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  githubDelivery,
  issueEvent,
  linearDelivery,
  openIntake,
  openIntakeStorage,
  pullEvent,
  replied,
  reviewEvent,
  TEAM,
  WORKSPACE,
  written,
} from "./hub-intake-fixture.ts";
import { openSources, SECRETS, sourcesConfig } from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

describe("refused deliveries are counted and logged with code and no body (AC 3)", () => {
  test("counts and logs every refusal class through the bounded logger without leaking the body", async () => {
    const logged: { event: string; fields: Record<string, unknown> }[] = [];
    const clock = createScriptedClock({
      wallMs: Temporal.Instant.from("2026-12-20T09:00:00Z").epochMilliseconds,
    });
    const logger = createBoundedLogger({
      clock,
      writer: {
        write: async (batch) => {
          logged.push(...batch);
        },
      },
      limits: { writeTimeoutMs: 1_000, failurePauseMs: 1 },
      events: {
        "hub.webhook.refused": {
          source: { labels: ["github", "linear", "unknown"] },
          code: "identifier",
          status: "finite",
          count: "finite",
          codeCount: "finite",
        },
      },
    });

    await using hub = await openIntake({
      onWebhookRefusal: ({
        source,
        code,
        status,
        count,
        codeCount,
        traceId,
      }) => {
        logger.log({
          level: status >= 500 ? "error" : "warn",
          event: "hub.webhook.refused",
          traceId,
          fields: {
            source: source ?? "unknown",
            code,
            status,
            count,
            codeCount,
          },
        });
      },
    });

    const secretSentinel = "SUPER_SECRET_PAYLOAD_BODY_DO_NOT_LOG_987654321";
    expect(
      replied(
        await hub.send(
          "github",
          githubDelivery(pullEvent({ secret: secretSentinel }), {
            secret: "wrong-secret",
          }),
        ),
      ),
    ).toEqual({ status: 401, result: "unauthorized" });

    expect(
      replied(
        await hub.send(
          "github",
          githubDelivery({ repository: { name: secretSentinel } }),
        ),
      ),
    ).toEqual({ status: 400, result: "invalid-request" });

    const signed = githubDelivery(pullEvent({ secret: secretSentinel }));
    expect(
      replied(
        await hub.send("github", {
          headers: [
            ...signed.headers,
            ["Content-Length", String(25 * 1024 * 1024 + 1)],
          ],
        }),
      ),
    ).toEqual({ status: 413, result: "payload-too-large" });

    hub.registry.failNextReads(50);
    expect(
      replied(
        await hub.send(
          "github",
          githubDelivery(pullEvent({ secret: secretSentinel })),
        ),
      ),
    ).toEqual({ status: 503, result: "recovery-paused" });
    hub.registry.failNextReads(0);

    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(issueEvent({ secret: secretSentinel }), {
            secret: "wrong-secret",
          }),
        ),
      ),
    ).toEqual({ status: 401, result: "unauthorized" });

    await logger.idle();

    expect(hub.webhookRefusals()).toEqual({
      total: 5,
      byCode: {
        unauthorized: 2,
        "invalid-request": 1,
        "payload-too-large": 1,
        "recovery-paused": 1,
      },
    });
    expect(logged).toHaveLength(5);
    expect(logged.map((entry) => entry.fields)).toEqual([
      {
        source: "github",
        code: "unauthorized",
        status: 401,
        count: 1,
        codeCount: 1,
      },
      {
        source: "github",
        code: "invalid-request",
        status: 400,
        count: 2,
        codeCount: 1,
      },
      {
        source: "github",
        code: "payload-too-large",
        status: 413,
        count: 3,
        codeCount: 1,
      },
      {
        source: "github",
        code: "recovery-paused",
        status: 503,
        count: 4,
        codeCount: 1,
      },
      {
        source: "linear",
        code: "unauthorized",
        status: 401,
        count: 5,
        codeCount: 2,
      },
    ]);
    expect(JSON.stringify(logged)).not.toContain(secretSentinel);
  });
});

describe("newly bound source acceptance and reuse intervals (AC 4)", () => {
  test("accepts a newly bound source within five seconds at cutover size (100 sources) while reusing served bindings", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-hub-new-bind-"));
    try {
      await using apis = await openSources("test-hub");
      const base = sourcesConfig(cwd, apis.registry);
      const repositories = Array.from({ length: 50 }, (_, index) => ({
        owner: LOCATION.owner,
        ownerId: LOCATION.ownerId,
        name: `repo-${index}`,
        repositoryId: String(2_000 + index),
      }));
      const teamIds = Array.from({ length: 50 }, (_, index) => `team-${index}`);
      const config = readSources({
        ...base,
        github: { ...base.github, repositories },
        linear: { ...base.linear, teamIds },
      });
      using opened = openIntakeStorage();
      const clock = createScriptedClock({
        wallMs: Temporal.Now.instant().epochMilliseconds,
      });
      const storage = {
        ...opened.storage,
        fence: {
          instanceId: "test-hub",
          coordinatorFenceToken: 1,
          recoveryEpoch: 1,
        },
        serving: () => true,
        async addPartition(partition: string) {
          opened.db
            .query(
              "INSERT OR IGNORE INTO partition_head VALUES (?, ?, 0, NULL, NULL)",
            )
            .run(partition, partition.split(":")[0] ?? "");
          return { ok: true, changed: true };
        },
      } as unknown as RecoveredHubStorage;
      const intake = connectSources({
        config,
        secrets: SECRETS,
        instanceId: "test-hub",
        storage,
        clock,
        fetch: (url, init) => {
          const { host, pathname, search } = new URL(url);
          return fetch(
            new URL(
              `/${host}${pathname}${search}`,
              apis.start.env.JIG_TEST_SOURCES_URL,
            ),
            init,
          );
        },
        onDefect: () => undefined,
      });
      const targetRepo = {
        id: 2_049,
        name: "repo-49",
        full_name: `${LOCATION.owner}/repo-49`,
        owner: { id: Number(LOCATION.ownerId), login: LOCATION.owner },
      };
      const deliver = (action: string) => {
        const body = JSON.stringify({
          ...reviewEvent(50_000, action),
          repository: targetRepo,
        });
        return intake.handlers.github?.({
          rawBody: new TextEncoder().encode(body),
          message: JSON.parse(body),
          signal: new AbortController().signal,
        } as never);
      };

      await expect((async () => await deliver("t0"))()).rejects.toThrow();

      await clock.advance(1_000);
      const bindings = createSourceBindings({
        store: apis.registry.store({ as: "admin" }),
        location: LOCATION,
        nowMs: apis.registry.clock.nowMs,
      });
      await bindings.activate(
        {
          kind: "repository",
          forgeId: "github.com",
          ownerId: LOCATION.ownerId,
          repoId: "2049",
        },
        { instanceId: "test-hub", unresolvedSends: 0 },
      );

      // At T=2s (< 5s negative reuse), cached outside avoids hammering the registry.
      const opsBeforeT2 = apis.registry.fake.operations().length;
      await clock.advance(1_000);
      await expect((async () => await deliver("t2"))()).rejects.toThrow();
      expect(apis.registry.fake.operations().length).toBe(opsBeforeT2);

      // At T=5s (within 5s of T=0, 4s after binding), newly bound source is accepted.
      await clock.advance(3_000);
      expect(await deliver("t5")).toEqual({
        status: 202,
        message: { result: "recorded" },
      });

      // Served binding stays cached for 16s * 100 = 1,600s (26m40s).
      const opsAfterServed = apis.registry.fake.operations().length;
      await clock.advance(300_000);
      expect(await deliver("t305")).toEqual({
        status: 202,
        message: { result: "recorded" },
      });
      expect(apis.registry.fake.operations().length).toBe(opsAfterServed);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("createBindingScope reuses outside for outsideForMs and served for forMs", async () => {
    let checks = 0;
    let mode: "outside" | "served" = "outside";
    let nowMs = 1_000_000;
    const subject = {
      kind: "repository" as const,
      forgeId: "github.com",
      ownerId: "9001",
      repoId: "1001",
    };
    const scope = createBindingScope({
      instanceId: "test-hub",
      reuse: { forMs: 1_600_000, outsideForMs: 5_000, nowMs: () => nowMs },
      registries: [
        {
          covers: () => true,
          async verify() {
            checks += 1;
            return mode === "served"
              ? {
                  mode: "managed",
                  subject,
                  pinnedInstanceId: "test-hub",
                  authorityGeneration: 1,
                  head: "a".repeat(40),
                  verifiedAtMs: nowMs,
                }
              : {
                  mode: "unmanaged",
                  subject,
                  proof: "explicit-record",
                  authorityGeneration: 1,
                  head: "a".repeat(40),
                  verifiedAtMs: nowMs,
                };
          },
        },
      ],
    });

    expect(await scope.check(subject)).toEqual({ kind: "outside" });
    expect(checks).toBe(1);
    // Consecutive outside checks back off exponentially (5s -> 10s -> ... -> 5m).
    nowMs += 4_999;
    expect(await scope.check(subject)).toEqual({ kind: "outside" });
    expect(checks).toBe(1);
    nowMs += 1;
    expect(await scope.check(subject)).toEqual({ kind: "outside" });
    expect(checks).toBe(2);
    // Second outside answer is cached for 10s (not 5s).
    mode = "served";
    nowMs += 9_999;
    expect(await scope.check(subject)).toEqual({ kind: "outside" });
    expect(checks).toBe(2);
    nowMs += 1;
    expect(await scope.check(subject)).toEqual({
      kind: "served",
      authorityGeneration: 1,
    });
    expect(checks).toBe(3);
    nowMs += 300_000;
    expect(await scope.check(subject)).toEqual({
      kind: "served",
      authorityGeneration: 1,
    });
    expect(checks).toBe(3);
  });
});

describe("Linear events for unconfigured teams (AC 5)", () => {
  test("answers 200 ignored for unconfigured teams in the configured organization while keeping foreign orgs 401", async () => {
    await using hub = await openIntake({
      linear: {
        organizationId: WORKSPACE,
        teamIds: new Set([TEAM]),
      },
    });
    const before = written(hub.db);

    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(
            issueEvent({
              data: {
                id: "issue-other",
                teamId: "unconfigured-team",
                identifier: "OTH-1",
                updatedAt: "2026-12-16T10:00:00.000Z",
              },
            }),
          ),
        ),
      ),
    ).toEqual({ status: 200, result: "ignored" });

    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(
            issueEvent({
              type: "Comment",
              data: {
                id: "comment-other",
                issue: {
                  id: "issue-other",
                  team: { id: "unconfigured-team" },
                },
              },
            }),
          ),
        ),
      ),
    ).toEqual({ status: 200, result: "ignored" });

    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(
            issueEvent({
              type: "Project",
              data: { id: "proj-1", teamId: "unconfigured-team" },
            }),
          ),
        ),
      ),
    ).toEqual({ status: 200, result: "ignored" });

    expect(written(hub.db)).toEqual(before);
    expect(hub.webhookRefusals().total).toBe(0);

    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(issueEvent({ organizationId: "workspace-2" })),
        ),
      ),
    ).toEqual({ status: 401, result: "unauthorized" });
    expect(hub.webhookRefusals().byCode.unauthorized).toBe(1);

    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(
            issueEvent({
              data: { id: "issue-moved", teamId: "unconfigured-team" },
              updatedFrom: { teamId: TEAM },
            }),
          ),
        ),
      ),
    ).toEqual({ status: 200, result: "recorded" });
    expect(written(hub.db).deliveries).toHaveLength(1);
  });
});

describe("optional GitHub appTokenFile configuration", () => {
  test("accepts and validates optional appTokenFile on sources.github", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-hub-app-token-"));
    try {
      const base = sourcesConfig(cwd);
      const appTokenFile = join(cwd, "github-app-token");
      writeFileSync(appTokenFile, "example-app-jwt-token\n", { mode: 0o600 });
      const parsed = readSources({
        ...base,
        github: { ...base.github, appTokenFile },
      });
      expect(parsed.github?.appTokenFile).toBe(appTokenFile);
      expect(() => readSourceSecrets(parsed)).not.toThrow();
      expect(() =>
        readSources({
          ...base,
          github: { ...base.github, appTokenFile: "relative-path" },
        }),
      ).toThrow();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
