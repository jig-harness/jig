/**
 * The process adapter's side of webhook intake: the settings' webhook
 * sources, the secrets files and their rotation (no delivery dropped while
 * both secrets are live), the GitHub App's token and transport, the
 * container's mounts and `jig doctor hub`'s webhook checks.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  budgetGovernorWith,
  memoryBudgetStore,
} from "../../../shared/outbound/budget-governor.ts";
import type { CallRecord } from "../../../shared/outbound/ledger.ts";
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import {
  intakeHarness,
  type IntakeHarness,
} from "../../core/__tests__/webhook-harness.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import { worldReader } from "../../core/world-reader.ts";
import { SWEEP_JOB } from "../../core/world-scheduling.ts";
import { sweepHandler } from "../../core/world-sweep.ts";
import { REDRIVE_JOB, redriveHandler } from "../../core/redrive.ts";
import { runCommand } from "../container.ts";
import {
  permissionProblems,
  webhookDoctorChecks,
  type WebhookDoctorProbes,
} from "../doctor-webhooks.ts";
import { readInstallationOwner } from "../../core/github-owners.ts";
import { appJwt, githubAppOutbound } from "../github-app.ts";
import { parseHubSettings } from "../settings.ts";
import {
  rotateWebhookSecret,
  secretsPath,
  secretsProvider,
} from "../webhook-secrets.ts";

const scratch = mkdtempSync(join(tmpdir(), "hub-webhooks-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;
const identity = { uid: userInfo().uid };
const fresh = () => join(scratch, `case-${++made}`, "secrets");
const FRESH = { kind: "fresh" } as const;
const FINISH = { kind: "finish" } as const;

const parse = (text: string) =>
  parseHubSettings(text, "/srv/hub/settings.yaml", {
    JIG_HOME: "/home/jig-hub/.jig",
  });

describe("the settings' webhook sources", () => {
  test("a source is served when named, with the App and the served teams", () => {
    const parsed = parse(
      "webhooks:\n  listen: 127.0.0.1:7462\n  github:\n    app: { id: 42, private_key: /srv/hub/app.pem }\n  linear:\n    queues: [eng, OPS]\n",
    );
    expect(parsed.ok && parsed.value.webhookSources).toEqual({
      github: { app: { id: 42, privateKey: "/srv/hub/app.pem" } },
      linear: { queues: ["ENG", "OPS"] },
    });
    expect(parsed.ok && parsed.value.secrets).toBe(
      "/home/jig-hub/.jig/hub/secrets",
    );
    const none = parse("");
    expect(none.ok && none.value.webhookSources).toEqual({
      github: null,
      linear: null,
    });
    const githubAlone = parse("webhooks:\n  github: {}\n");
    expect(githubAlone.ok && githubAlone.value.webhookSources.github).toEqual({
      app: null,
    });
  });

  test("GitHub owners are case-insensitive, and an empty list is explicit", () => {
    const settings = (owners: string) =>
      parse(
        `webhooks:\n  github:\n    app: { id: 42, private_key: /k.pem }\n    owners: ${owners}\n`,
      );
    const owners = settings("[Team-One, team-one, managed_acme]");
    const empty = settings("[]");
    expect(owners.ok && owners.value.webhookSources.github?.owners).toEqual([
      "team-one",
      "managed_acme",
    ]);
    expect(empty.ok && empty.value.webhookSources.github?.owners).toEqual([]);
    expect(settings("[team/repo]").ok).toBe(false);
    expect(settings("null").ok).toBe(false);
    expect(parse("webhooks:\n  github:\n    owners: [team-one]\n").ok).toBe(
      false,
    );
  });

  test("a malformed App, team list or unknown key is refused", () => {
    expect(
      parse("webhooks:\n  github:\n    app: { id: abc, private_key: /k }\n").ok,
    ).toBe(false);
    expect(parse("webhooks:\n  github:\n    app: { id: 1 }\n").ok).toBe(false);
    expect(parse("webhooks:\n  linear:\n    queues: [ENG-1]\n").ok).toBe(false);
    expect(parse("webhooks:\n  jira: {}\n").ok).toBe(false);
  });
});

describe("the secrets and their rotation", () => {
  let harness: IntakeHarness | null = null;
  afterEach(() => {
    harness?.close();
    harness = null;
  });

  test("a rotation with both secrets live drops no delivery; after --finish the older is refused", async () => {
    const directory = fresh();
    const first = rotateWebhookSecret(directory, "github", FRESH, identity);
    if (!first.ok || first.value.secret === null)
      throw new Error("no first secret");
    const old = first.value.secret;
    expect(old).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(secretsPath(directory, "github")).mode & 0o777).toBe(0o600);
    harness = intakeHarness(["ENG"], secretsProvider(directory, identity));
    const push = (n: number) => ({
      after: `sha-${n}`,
      repository: { full_name: "acme/widgets" },
    });
    expect((await harness.github(push(1), "d-1", { secret: old })).status).toBe(
      202,
    );
    const second = rotateWebhookSecret(directory, "github", FRESH, identity);
    if (!second.ok || second.value.secret === null)
      throw new Error("no second secret");
    const renewed = second.value.secret;
    // Both live: the sender may sign with either while it switches.
    expect((await harness.github(push(2), "d-2", { secret: old })).status).toBe(
      202,
    );
    expect(
      (await harness.github(push(3), "d-3", { secret: renewed })).status,
    ).toBe(202);
    const third = rotateWebhookSecret(directory, "github", FRESH, identity);
    expect(third.ok ? null : third.failure.code).toBe("refused");
    expect(rotateWebhookSecret(directory, "github", FINISH, identity).ok).toBe(
      true,
    );
    expect(readFileSync(secretsPath(directory, "github"), "utf8")).toBe(
      `${renewed}\n`,
    );
    expect((await harness.github(push(4), "d-4", { secret: old })).status).toBe(
      401,
    );
    expect(
      (await harness.github(push(5), "d-5", { secret: renewed })).status,
    ).toBe(202);
    const again = rotateWebhookSecret(directory, "github", FINISH, identity);
    expect(again.ok ? null : again.failure.code).toBe("refused");
  });

  test("a secrets file or directory another user can read is refused", () => {
    const directory = fresh();
    rotateWebhookSecret(directory, "linear", FRESH, identity);
    const provide = secretsProvider(directory, identity);
    expect(provide("linear").ok).toBe(true);
    chmodSync(secretsPath(directory, "linear"), 0o644);
    const exposed = provide("linear");
    expect(exposed.ok ? null : exposed.failure.code).toBe("exposed");
    chmodSync(secretsPath(directory, "linear"), 0o600);
    chmodSync(directory, 0o755);
    const open = provide("linear");
    expect(open.ok ? null : open.failure.code).toBe("exposed");
    chmodSync(directory, 0o700);
    const absent = provide("github");
    expect(absent.ok ? null : absent.failure.code).toBe("absent");
  });

  test("jig hub rotate webhook prints a fresh secret, refuses a third, and --finish drops the older", () => {
    const home = join(scratch, `case-${++made}`, ".jig");
    const jig = resolve(import.meta.dir, "../../../jig.ts");
    const run = (...args: string[]) =>
      Bun.spawnSync(
        [process.execPath, jig, "hub", "rotate", "webhook", ...args],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, JIG_HOME: home },
        },
      );
    const first = run("github");
    expectSpawnExit(first, 0);
    expect(first.stdout.toString().trim()).toMatch(/^[0-9a-f]{64}$/);
    expectSpawnExit(run("github", "--finish"), 1);
    expectSpawnExit(run("github"), 0);
    const third = run("github");
    expectSpawnExit(third, 1);
    expect(third.stderr.toString()).toContain("--finish");
    expectSpawnExit(run("github", "--finish"), 0);
    expect(
      readFileSync(join(home, "hub", "secrets", "webhook-github"), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1);
    expectSpawnExit(run("jira"), 2);
  });

  test("jig hub rotate webhook --secret-stdin takes the sender's secret, trimmed, and refuses an empty or short one", () => {
    const home = join(scratch, `case-${++made}`, ".jig");
    const jig = resolve(import.meta.dir, "../../../jig.ts");
    const run = (stdin: string, ...args: string[]) =>
      Bun.spawnSync(
        [process.execPath, jig, "hub", "rotate", "webhook", "linear", ...args],
        {
          stdin: new TextEncoder().encode(stdin),
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, JIG_HOME: home },
        },
      );
    const file = join(home, "hub", "secrets", "webhook-linear");
    const given = `lin_wh_${"a".repeat(40)}`;
    const empty = run("  \n", "--secret-stdin");
    expectSpawnExit(empty, 1);
    expect(empty.stderr.toString()).toContain("empty");
    expectSpawnExit(run("short-secret\n", "--secret-stdin"), 1);
    expect(existsSync(file)).toBe(false);
    const first = run(`  ${given}\n`, "--secret-stdin");
    expectSpawnExit(first, 0);
    // The secret the sender made is never printed back.
    expect(first.stdout.toString()).toBe("");
    expect(readFileSync(file, "utf8")).toBe(`${given}\n`);
    const next = `lin_wh_${"b".repeat(40)}`;
    expectSpawnExit(run(next, "--secret-stdin"), 0);
    // Two live: a third is refused, as for a fresh secret.
    expectSpawnExit(run(`lin_wh_${"c".repeat(40)}`, "--secret-stdin"), 1);
    expectSpawnExit(run("", "--finish", "--secret-stdin"), 2);
    expectSpawnExit(run("", "--finish"), 0);
    expect(readFileSync(file, "utf8")).toBe(`${next}\n`);
  });
});

describe("the GitHub App", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const now = 1_800_000_000_000;

  test("its token is RS256 over its id, issued a minute back and expiring within 10 minutes", () => {
    const token = appJwt(42, privateKey, now);
    const [header, claims, signature] = token.split(".") as [
      string,
      string,
      string,
    ];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const body = JSON.parse(Buffer.from(claims, "base64url").toString());
    expect(body).toEqual({
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
      iss: "42",
    });
    expect(body.exp - now / 1000).toBeLessThanOrEqual(600);
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  test("its transport signs in, keeps every id in a recorded App log page, and lets redrive read it", async () => {
    const asked: { url: string; init: RequestInit }[] = [];
    const records: CallRecord[] = [];
    // Recorded from GitHub with identifying values replaced and wire types preserved.
    const page = readFileSync(
      new URL("fixtures/github-app-deliveries.json", import.meta.url),
      "utf8",
    );
    const port = githubAppOutbound({
      app: { id: 42, privateKey: "/unused.pem" },
      identity,
      database: scratch,
      key: privateKey,
      now: () => now,
      governor: budgetGovernorWith(memoryBudgetStore()),
      record: (call) => records.push(call),
      fetch: async (url, init) => {
        asked.push({ url, init });
        return new Response(page, {
          status: 200,
          headers: {
            link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=abc>; rel="next"',
          },
        });
      },
    });
    const answered = await port.call(
      {
        unit: "test",
        signal: new AbortController().signal,
        deadlineAt: now + 10_000,
      },
      {
        system: "github",
        operation: "GET /app/hook/deliveries",
        repository: null,
        read: true,
        method: "GET",
        path: "/app/hook/deliveries?per_page=100",
      },
    );
    expect(answered).toMatchObject({
      ok: true,
      value: {
        status: 200,
        notModified: false,
        next: "/app/hook/deliveries?per_page=100&cursor=abc",
      },
    });
    expect(answered.ok && answered.value.body).toEqual([
      expect.objectContaining({ id: "3800000000000000090" }),
      expect.objectContaining({ id: "3800000000000000089" }),
      expect.objectContaining({ id: "3800000000000000088" }),
      expect.objectContaining({ id: "3800000000000000087" }),
      expect.objectContaining({ id: "3800000000000000086" }),
    ]);
    expect(asked[0]?.url).toBe(
      "https://api.github.com/app/hook/deliveries?per_page=100",
    );
    const sentHeaders = (asked[0]?.init.headers ?? {}) as Record<
      string,
      string
    >;
    const authorization = sentHeaders.Authorization;
    expect(authorization).toBe(`Bearer ${appJwt(42, privateKey, now)}`);
    expect(records).toEqual([
      expect.objectContaining({
        operation: "GET /app/hook/deliveries",
        requests: 1,
        cost: 1,
        unit: "requests",
      }),
    ]);
    const harness = intakeHarness();
    try {
      const run = redriveHandler(
        {
          ...harness.ports,
          outbound: {
            call: async () =>
              answered.ok ? ok({ ...answered.value, next: null }) : answered,
          },
        },
        { configured: true },
      );
      const clock = harness.ports.clock;
      expect(
        await run(
          {
            unit: "test",
            signal: new AbortController().signal,
            deadlineAt: clock.now() + 10_000,
          },
          { job: REDRIVE_JOB, dueAt: clock.now() },
        ),
      ).toEqual(ok(undefined));
      expect(harness.rows("redrive_marks")).toMatchObject([
        { source: "github", reached_at: now },
      ]);
    } finally {
      harness.close();
    }
  });

  test("installation owner lookups share an App JWT request and reuse its answer", async () => {
    const paths: string[] = [];
    const port = githubAppOutbound({
      app: { id: 42, privateKey: "/unused.pem" },
      identity,
      database: scratch,
      key: privateKey,
      now: () => now,
      owners: ["owner"],
      governor: budgetGovernorWith(memoryBudgetStore()),
      record: () => undefined,
      fetch: async (url, init) => {
        paths.push(new URL(url).pathname);
        expect(new Headers(init.headers).get("authorization")).toBe(
          `Bearer ${appJwt(42, privateKey, now)}`,
        );
        return Response.json({ id: 17, account: { login: "Owner" } });
      },
    });
    const context = {
      unit: "test",
      signal: AbortSignal.timeout(10_000),
      deadlineAt: now + 10_000,
    };
    const read = () => readInstallationOwner(port, context, 17);
    expect(await Promise.all([read(), read()])).toEqual([
      ok("Owner"),
      ok("Owner"),
    ]);
    expect(await read()).toEqual(ok("Owner"));
    expect(paths).toEqual(["/app/installations/17"]);
  });

  test("sweep and host read-through never use an excluded installation token", async () => {
    const seen: string[] = [];
    const port = githubAppOutbound({
      app: { id: 42, privateKey: "/unused.pem" },
      identity,
      database: scratch,
      key: privateKey,
      now: () => now,
      owners: ["owner"],
      governor: budgetGovernorWith(memoryBudgetStore()),
      record: () => undefined,
      fetch: async (url) => {
        const path = new URL(url).pathname;
        seen.push(path);
        return Response.json({ id: 17, account: { login: "outside" } });
      },
    });
    const harness = intakeHarness();
    try {
      const repository = "owner/project";
      const ports = { ...harness.ports, outbound: port };
      const reader = worldReader(ports, []);
      const at = ports.clock.now();
      const context = {
        unit: "test",
        signal: AbortSignal.timeout(10_000),
        deadlineAt: at + 10_000,
      };
      const sweep = sweepHandler(ports, reader, {
        github: true,
        queues: [],
        repositories: () => ok([repository]),
      });
      const swept = await sweep(context, { job: SWEEP_JOB, dueAt: at });
      expect(swept.ok ? null : swept.failure.code).toBe("stale");
      expect(
        harness.events.some(
          ({ name, code }) =>
            name === "hub.world.target-unreadable" && code === "unauthorized",
        ),
      ).toBe(true);
      const scope = { repositories: [repository], queues: [] };
      const readThrough = hostWorldReader(ports, reader);
      const answer = await readThrough(
        context,
        {
          host: "test-host",
          kind: "host",
          request: {
            ...scope,
            name: "host",
            user: "test",
            machineId: "test",
            version: "1.0.0",
            releaseAt: 0,
            publicKey: "test",
          },
          scope,
          enrolledAt: at,
          expiresAt: at + 60_000,
          revokedAt: null,
          nextExpiresAt: null,
        },
        { targets: [{ repository, kind: "repo" }], notOlderThan: at },
      );
      expect(
        answer.ok && JSON.parse(answer.value.body as string).failures,
      ).toEqual([{ index: 0, code: "unauthorized" }]);
      expect(seen).toEqual(["/repos/owner/project/installation"]);
    } finally {
      harness.close();
    }
  });

  test("repository reads sign as the installation and keep a revalidated page's cursor", async () => {
    const seen: Array<{
      path: string;
      auth: string | null;
      validator: string | null;
    }> = [];
    const ledger: CallRecord[] = [];
    const next = "/repos/owner/project/pulls?page=2";
    const port = githubAppOutbound({
      app: { id: 42, privateKey: "/unused.pem" },
      identity,
      database: scratch,
      key: privateKey,
      now: () => now,
      governor: budgetGovernorWith(memoryBudgetStore()),
      record: (call) => ledger.push(call),
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        const headers = new Headers(init.headers);
        seen.push({
          path,
          auth: headers.get("authorization"),
          validator: headers.get("if-none-match"),
        });
        switch (path) {
          case "/repos/owner/project/installation":
            return Response.json({ id: 17 });
          case "/app/installations/17/access_tokens":
            return Response.json({
              token: "installation",
              expires_at: new Date(now + 3_600_000).toISOString(),
            });
          default:
            return headers.get("if-none-match") === '"abc"'
              ? new Response(null, { status: 304 })
              : Response.json([{ number: 7 }], {
                  headers: {
                    etag: '"abc"',
                    link: `<https://api.github.com${next}>; rel="next"`,
                  },
                });
        }
      },
    });
    const read = () =>
      port.call(
        {
          unit: "test",
          signal: new AbortController().signal,
          deadlineAt: now + 10_000,
        },
        {
          system: "github",
          operation: "hub.world.rest",
          repository: "owner/project",
          read: true,
          method: "GET",
          path: "/repos/owner/project/pulls",
          conditional: true,
        },
      );
    expect(await read()).toEqual(
      ok({ status: 200, body: [{ number: 7 }], notModified: false, next }),
    );
    expect(await read()).toEqual(
      ok({ status: 304, body: [{ number: 7 }], notModified: true, next }),
    );
    expect(seen).toEqual([
      {
        path: "/repos/owner/project/installation",
        auth: `Bearer ${appJwt(42, privateKey, now)}`,
        validator: null,
      },
      {
        path: "/app/installations/17/access_tokens",
        auth: `Bearer ${appJwt(42, privateKey, now)}`,
        validator: null,
      },
      {
        path: "/repos/owner/project/pulls",
        auth: "Bearer installation",
        validator: null,
      },
      {
        path: "/repos/owner/project/pulls",
        auth: "Bearer installation",
        validator: '"abc"',
      },
    ]);
    expect(ledger.at(-1)).toMatchObject({
      system: "github",
      repository: "owner/project",
      credential: "github-app:42:installation:17",
      cost: 0,
      notModified: 1,
    });
  });

  test("concurrent repository reads share App authentication even if the first one stops waiting", async () => {
    const paths: string[] = [];
    const began = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const port = githubAppOutbound({
      app: { id: 42, privateKey: "/unused.pem" },
      identity,
      database: scratch,
      key: privateKey,
      now: () => now,
      governor: budgetGovernorWith(memoryBudgetStore()),
      record: () => undefined,
      fetch: async (url) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path.endsWith("/installation")) {
          began.resolve();
          await resumed.promise;
          return Response.json({ id: 17 });
        }
        if (path.endsWith("/access_tokens"))
          return Response.json({
            token: "installation",
            expires_at: new Date(now + 3_600_000).toISOString(),
          });
        return Response.json([]);
      },
    });
    const read = (signal: AbortSignal, pull: number) =>
      port.call(
        { unit: "test", signal, deadlineAt: now + 10_000 },
        {
          system: "github",
          operation: "hub.world.rest",
          repository: "owner/project",
          read: true,
          method: "GET",
          path: `/repos/owner/project/pulls/${pull}`,
          conditional: true,
        },
      );
    const first = new AbortController();
    const cancelled = read(first.signal, 1);
    await began.promise;
    const second = read(new AbortController().signal, 2);
    first.abort();
    resumed.resolve();
    expect(await cancelled).toMatchObject({
      ok: false,
      failure: { code: "unreachable" },
    });
    expect(await second).toMatchObject({ ok: true });
    expect(paths).toEqual([
      "/repos/owner/project/installation",
      "/app/installations/17/access_tokens",
      "/repos/owner/project/pulls/2",
    ]);
  });

  test("a next-page link it cannot follow fails the call rather than reading as the last page", async () => {
    const answer = (link: string | null) =>
      githubAppOutbound({
        app: { id: 42, privateKey: "/unused.pem" },
        identity,
        database: scratch,
        key: privateKey,
        now: () => now,
        governor: budgetGovernorWith(memoryBudgetStore()),
        record: () => undefined,
        fetch: async () =>
          new Response("[]", {
            status: 200,
            headers: link === null ? {} : { link },
          }),
      }).call(
        {
          unit: "test",
          signal: new AbortController().signal,
          deadlineAt: now + 10_000,
        },
        {
          system: "github",
          operation: "GET /app/hook/deliveries",
          repository: null,
          read: true,
          method: "GET",
          path: "/app/hook/deliveries?per_page=100",
        },
      );
    const last = await answer(null);
    expect(last.ok ? last.value.next : "failed").toBeNull();
    const elsewhere = await answer(
      '<https://evil.example/app/hook/deliveries?cursor=abc>; rel="next"',
    );
    expect(elsewhere.ok ? null : elsewhere.failure.code).toBe("invalid");
  });

  test("its permissions are read-only and never Contents", () => {
    const read = {
      metadata: "read",
      pull_requests: "read",
      issues: "read",
      checks: "read",
      statuses: "read",
      actions: "read",
    };
    expect(permissionProblems({ permissions: read })).toEqual([]);
    expect(
      permissionProblems({ permissions: { ...read, contents: "read" } }),
    ).toEqual(["it asks for Contents, which the hub never reads"]);
    expect(
      permissionProblems({ permissions: { ...read, issues: "write" } }),
    ).toEqual([
      "it asks to write issues; the hub only reads",
      "it does not read issues",
    ]);
  });
});

test("the container mounts the secrets' directory and application credentials read-only", () => {
  const parsed = parse(
    "database: /srv/hub/data\nwebhooks:\n  github:\n    app: { id: 42, private_key: /srv/hub/app.pem }\n  linear:\n    token_file: /srv/hub/linear-token\n",
  );
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  const command = runCommand("podman", parsed.value, "1.2.3", {
    uid: 1,
    gid: 1,
    home: "/home/jig-hub",
  });
  expect(command).toContain(
    "/home/jig-hub/.jig/hub/secrets:/home/jig-hub/.jig/hub/secrets:ro",
  );
  expect(command).toContain("/srv/hub/app.pem:/srv/hub/app.pem:ro");
  expect(command).toContain("/srv/hub/linear-token:/srv/hub/linear-token:ro");
});

describe("jig doctor hub's webhook checks", () => {
  const settingsFor = (directory: string, database: string) => {
    const parsed = parseHubSettings(
      `database: ${database}\nwebhooks:\n  github:\n    app: { id: 42, private_key: /k.pem }\n  linear:\n    queues: [ENG]\n`,
      "/srv/hub/settings.yaml",
      { JIG_HOME: join(directory, "..", "..") },
    );
    if (!parsed.ok) throw new Error(parsed.failure.reason);
    return { ...parsed.value, secrets: directory };
  };
  const probes = (
    overrides: Partial<WebhookDoctorProbes> = {},
  ): WebhookDoctorProbes => ({
    github: async (_app, path) =>
      path === "/app"
        ? ok({
            body: {
              permissions: {
                metadata: "read",
                pull_requests: "read",
                issues: "read",
                checks: "read",
                statuses: "read",
                actions: "read",
              },
            },
          })
        : ok({ body: [] }),
    deliver: async () =>
      ok({ status: 200, body: '{"acknowledged":true,"outcome":"ping"}' }),
    now: () => 1_800_000_000_000,
    ...overrides,
  });

  test("secrets, the App, the subscription and the probe, and Linear's subscription unchecked", async () => {
    const directory = fresh();
    const database = join(directory, "..", "data");
    mkdirSync(database, { recursive: true });
    rotateWebhookSecret(directory, "github", FRESH, identity);
    rotateWebhookSecret(directory, "linear", FRESH, identity);
    writeFileSync(
      join(database, "serve.json"),
      JSON.stringify({
        pid: 1,
        startedAt: "",
        listeners: [{ name: "webhook", address: "http://127.0.0.1:7462" }],
      }),
    );
    const delivered: string[] = [];
    const checks = await webhookDoctorChecks(
      settingsFor(directory, database),
      identity,
      probes({
        deliver: async (url, headers) => {
          delivered.push(`${url} ${headers["x-github-event"]}`);
          return ok({
            status: 200,
            body: '{"acknowledged":true,"outcome":"ping"}',
          });
        },
      }),
    );
    expect(checks.map((check) => [check.id, check.status])).toEqual([
      ["hub:webhook-secret:github", "pass"],
      ["hub:webhook-secret:linear", "pass"],
      ["hub:github-app", "pass"],
      ["hub:github-installations", "pass"],
      ["hub:github-subscription", "pass"],
      ["hub:delivery-probe", "pass"],
      ["hub:linear-subscription", "warn"],
    ]);
    expect(delivered).toEqual(["http://127.0.0.1:7462/webhooks/github ping"]);
  });

  test("a delivery log that is not a list warns that it could not be read", async () => {
    const directory = fresh();
    const database = join(directory, "..", "data");
    mkdirSync(database, { recursive: true });
    rotateWebhookSecret(directory, "github", FRESH, identity);
    const checks = await webhookDoctorChecks(
      settingsFor(directory, database),
      identity,
      probes({
        github: async (_app, path) =>
          path === "/app"
            ? ok({ body: { permissions: {} } })
            : ok({ body: { message: "not a list" } }),
      }),
    );
    expect(
      checks.find((check) => check.id === "hub:github-subscription"),
    ).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("cannot read the App's delivery log"),
    });
  });

  test.each([
    {
      owners: ["first"],
      status: "fail",
      second: "outside webhooks.github.owners",
    },
    {
      owners: ["first", "second"],
      status: "pass",
      second: "selected repositories",
    },
    { owners: undefined, status: "pass", second: "selected repositories" },
  ])(
    "lists every installation across pages and reports $status for owners $owners",
    async ({ owners, status, second }) => {
      const directory = fresh();
      const settings = settingsFor(directory, join(directory, "..", "data"));
      const paths: string[] = [];
      const inventory = [
        { id: 1, account: { login: "First" }, repository_selection: "all" },
        {
          id: 2,
          account: { login: "Second" },
          repository_selection: "selected",
        },
      ];
      const checks = await webhookDoctorChecks(
        {
          ...settings,
          webhookSources: {
            ...settings.webhookSources,
            github: {
              app: settings.webhookSources.github?.app ?? null,
              ...(owners === undefined ? {} : { owners }),
            },
          },
        },
        identity,
        probes({
          github: async (_app, path) => {
            if (!path.startsWith("/app/installations?"))
              return ok({ body: [] });
            paths.push(path);
            const next = "/app/installations?per_page=100&page=2";
            return path === next
              ? ok({ body: [inventory[1]] })
              : ok({ body: [inventory[0]], next });
          },
        }),
      );
      expect(paths).toEqual([
        "/app/installations?per_page=100",
        "/app/installations?per_page=100&page=2",
      ]);
      const inventoryCheck = checks.find(
        (check) => check.id === "hub:github-installations",
      );
      expect(inventoryCheck?.status).toBe(status);
      expect(inventoryCheck?.detail).toContain(
        "First (installation 1, all repositories)",
      );
      expect(inventoryCheck?.detail).toContain(
        "Second (installation 2, selected repositories)",
      );
      expect(inventoryCheck?.detail).toContain(second);
    },
  );

  test("a missing secret, Contents and a failing subscription each fail; with no secret the probe is skipped", async () => {
    const directory = fresh();
    const database = join(directory, "..", "data");
    mkdirSync(database, { recursive: true });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(database, "serve.json"),
      JSON.stringify({
        pid: 1,
        startedAt: "",
        listeners: [{ name: "webhook", address: "http://127.0.0.1:7462" }],
      }),
    );
    const at = isoFromMs(1_800_000_000_000 - 60_000);
    const checks = await webhookDoctorChecks(
      settingsFor(directory, database),
      identity,
      probes({
        github: async (_app, path) =>
          path === "/app"
            ? ok({ body: { permissions: { contents: "read" } } })
            : path.startsWith("/app/hook/")
              ? ok({
                  body: [
                    { status: "OK", delivered_at: at },
                    { status: "Invalid HTTP Response: 401", delivered_at: at },
                    { status: "Invalid HTTP Response: 401", delivered_at: at },
                  ],
                })
              : ok({ body: [] }),
        deliver: async () =>
          ok({ status: 401, body: '{"error":{"code":"bad-signature"}}' }),
      }),
    );
    const status = Object.fromEntries(
      checks.map((check) => [check.id, check.status]),
    );
    expect(status).toMatchObject({
      "hub:webhook-secret:github": "fail",
      "hub:github-app": "fail",
      "hub:github-subscription": "fail",
      "hub:delivery-probe": "skip",
    });
  });

  test("a probe the running hub does not acknowledge fails", async () => {
    const directory = fresh();
    const database = join(directory, "..", "data");
    mkdirSync(database, { recursive: true });
    rotateWebhookSecret(directory, "github", FRESH, identity);
    writeFileSync(
      join(database, "serve.json"),
      JSON.stringify({
        pid: 1,
        startedAt: "",
        listeners: [{ name: "webhook", address: "http://127.0.0.1:7462" }],
      }),
    );
    const checks = await webhookDoctorChecks(
      settingsFor(directory, database),
      identity,
      probes({
        deliver: async () =>
          ok({ status: 401, body: '{"error":{"code":"bad-signature"}}' }),
      }),
    );
    expect(
      checks.find((check) => check.id === "hub:delivery-probe")?.status,
    ).toBe("fail");
  });
});
