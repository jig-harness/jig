import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createJsonLinesWriter } from "../../packages/hub/src/adapters/json-lines-writer.ts";
import { createBoundedLogger } from "../../packages/hub/src/core/logger.ts";
import { createHubIdentity } from "../../packages/hub/src/identity/index.ts";
import {
  ADMINISTRATION_LOG_EVENTS,
  type AdministrationAudit,
  administrationSocket,
  logAdministration,
  openAdministration,
} from "../../packages/hub/src/program/administration-channel.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import { FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { openFixture, send, tokens, tool } from "./hub-viewer-fixture.ts";
import { holdNamed } from "./hub-viewer-requests.ts";

type Fixture = Awaited<ReturnType<typeof openFixture>>;
type Verb = "retry" | "hold" | "release" | "stop";

const MAIN = join(import.meta.dirname, "../../packages/hub/src/main.ts");
const DIGEST = "a".repeat(64);
const digestOf = (text: string) => digestBytes(new TextEncoder().encode(text));

function requestPayload(verb: Verb, reason?: string, key = `${verb}-1`) {
  return {
    ...(verb === "stop"
      ? { scope: "drive" }
      : { expectedEvidenceRevision: 42 }),
    ...(verb === "retry" ? { attempt: 1 } : {}),
    workId: "work-7",
    idempotencyKey: key,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** The hold or stop that a release in these tests lifts. */
function named(fx: Fixture, verb: Verb) {
  if (verb !== "release") return {};
  const control = fx.db
    .query<{ request_id: string }, []>(
      `SELECT request_id FROM control_request WHERE disposition IS NULL
        AND action IN ('hold','stop') LIMIT 1`,
    )
    .get();
  return { holdId: holdNamed(control?.request_id ?? "none") };
}

async function submitControl(
  fx: Fixture,
  verb: Verb,
  reason?: string,
  key?: string,
) {
  const sent = await send(fx.handler(), verb, {
    ...requestPayload(verb, reason, key),
    ...named(fx, verb),
  });
  expect(sent.status).toBe(200);
  return sent.body.payload.requestId;
}

/** Every stored value of the named tables, as bytes. */
function contents(path: string, tables?: readonly string[]) {
  using db = new Database(path, { readonly: true });
  const names =
    tables ??
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type='table'",
      )
      .all()
      .map(({ name }) => name);
  return Buffer.concat(
    names.flatMap((name) =>
      db
        .query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`)
        .all()
        .flatMap((row) => Object.values(row))
        .map((cell) =>
          cell instanceof Uint8Array ? cell : Buffer.from(String(cell)),
        ),
    ),
  );
}

const files = (path: string) =>
  Buffer.concat(
    [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file)),
  );

const anchorPath = (fx: Fixture) => join(fx.dir, "anchor.sqlite");
const evidenceOf = (fx: Fixture) =>
  contents(anchorPath(fx), ["recovery_evidence"]);

function inAnchor(fx: Fixture, statement: string, values: string[] = []) {
  using db = new Database(anchorPath(fx));
  db.run(statement, values);
}

/** Write the minimal Hub config file that `administration-cli` reads. */
function writeHubConfig(fx: Fixture): string {
  const configPath = join(fx.dir, "hub.json");
  const address = { hostname: "127.0.0.1", port: 0 };
  writeFileSync(
    join(fx.dir, "signer"),
    generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  writeFileSync(join(fx.dir, "anchor"), "postgres://writer@127.0.0.1:1/unused");
  writeFileSync(join(fx.dir, "front"), FRONT_SECRET);
  writeFileSync(
    configPath,
    JSON.stringify({
      instanceId: fx.config.instance.instanceId,
      generation: fx.config.instance.generation,
      databasePath: fx.config.databasePath,
      expectedManifestDigest: DIGEST,
      expectedPackageDigest: DIGEST,
      compatiblePackageDigests: [],
      expectedRelayDigest: DIGEST,
      relayPath: fx.dir,
      recoveryUrlFile: join(fx.dir, "anchor"),
      recoveryOperatorUrlFile: join(fx.dir, "anchor"),
      signingKeyFile: join(fx.dir, "signer"),
      frontSecretFile: join(fx.dir, "front"),
      authMode: "front",
      dashboardOrigin: "http://viewer.test",
      listeners: { webhooks: address, host: address, feed: address },
      shutdownMs: 2000,
    }),
  );
  return configPath;
}

/** Run the Hub's server-only `reason` CLI command in a subprocess. */
async function runAdminCli(
  configPath: string,
  args: readonly string[],
  expectedCode = 0,
) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      MAIN,
      args[0] ?? "",
      configPath,
      ...args.slice(1),
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 20_000 },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, expectedCode, args.join(" "));
  // Terminal output must never carry unescaped control or bidi characters.
  expect((stdout + stderr).trimEnd()).not.toMatch(
    /[\p{Cc}\p{Cf}\u2028\u2029]/u,
  );
  return expectedCode === 0 ? JSON.parse(stdout.trim()) : stderr.trim();
}

async function mountAdmin(
  fx: Fixture,
  nowMs: () => number,
  onAudit?: (record: AdministrationAudit) => void,
) {
  const identity = await createHubIdentity({
    hub: fx.hub(),
    instance: fx.config.instance,
    signingKey: generateKeyPairSync("ed25519").privateKey,
    databasePath: fx.config.databasePath,
    onDefect: () => undefined,
    dashboardOrigin: "http://viewer.test",
    now: nowMs,
    frontSecret: FRONT_SECRET,
    random: randomBytes,
  });
  const channel = await openAdministration(
    {
      databasePath: fx.config.databasePath,
      instanceId: fx.config.instance.instanceId,
      fenceToken: fx.hub().fence.coordinatorFenceToken,
    },
    identity.administration,
    (cause) => {
      throw cause;
    },
    onAudit,
  );
  return { identity, channel };
}

test("shows a control request's reason text, reports removed and none, and refuses unknown requests", async () => {
  let nowMs = 1_800_000_000_000;
  const fx = await openFixture({ hubNow: () => nowMs });
  try {
    const configPath = writeHubConfig(fx);
    const { channel } = await mountAdmin(fx, () => nowMs);
    await using _admin = channel;

    // Include BOM, ANSI escape, bidi override and emoji to prove safe escaping
    // with lossless JSON round-trip.
    const rawReason = "\uFEFFhold: \u001b[31m\u202eAda asked about 🦊";
    const withReason = await submitControl(fx, "hold", rawReason, "hold-show");
    const withoutReason = await submitControl(
      fx,
      "release",
      undefined,
      "release-none",
    );

    expect(
      await runAdminCli(configPath, ["reason", "show", withReason]),
    ).toEqual({
      requestId: withReason,
      action: "hold",
      workId: "work-7",
      reasonDigest: digestOf(rawReason),
      state: "recorded",
      text: rawReason,
    });

    expect(
      await runAdminCli(configPath, ["reason", "show", withoutReason]),
    ).toEqual({
      requestId: withoutReason,
      action: "release",
      workId: "work-7",
      reasonDigest: null,
      state: "none",
    });

    expect(
      await runAdminCli(configPath, ["reason", "remove", withoutReason]),
    ).toEqual({
      requestId: withoutReason,
      action: "release",
      workId: "work-7",
      reasonDigest: null,
      state: "none",
      alreadyRemoved: false,
    });

    // An administrator's own control has no viewer reason and is not found.
    await fx.hub().recordWorkControl({
      requestId: "admin-stop",
      target: "elsewhere",
      action: "stop",
      actor: "administrator",
      revision: 1,
    });
    // Neither has a hold that the Hub itself put on refused or asking work.
    for (const held of ["refused:op-1", "question:op-1"])
      fx.db.run(
        `INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
          VALUES ('work',?,'elsewhere','hold','hub',1,'{"attempt":1}')`,
        [held],
      );
    for (const missing of [
      "absent-request",
      "admin-stop",
      "refused:op-1",
      "question:op-1",
    ]) {
      expect(
        await runAdminCli(configPath, ["reason", "show", missing], 1),
      ).toStartWith("not-found:");
      expect(
        await runAdminCli(configPath, ["reason", "remove", missing], 1),
      ).toStartWith("not-found:");
    }
    expect(
      await runAdminCli(configPath, ["reason", "bogus", withReason], 1),
    ).toBe("invalid-request: unknown command");
    expect(await runAdminCli(configPath, ["reason", "show"], 1)).toBe(
      "invalid-configuration",
    );

    nowMs += 5_000;
    const actor = userInfo().username;
    const removed = await runAdminCli(configPath, [
      "reason",
      "remove",
      withReason,
    ]);
    expect(removed).toEqual({
      requestId: withReason,
      action: "hold",
      workId: "work-7",
      reasonDigest: digestOf(rawReason),
      state: "removed",
      alreadyRemoved: false,
      removedBy: actor,
      removedAtMs: nowMs,
    });

    // Showing an already-removed request shows it as removed with no text.
    const shownAfter = await runAdminCli(configPath, [
      "reason",
      "show",
      withReason,
    ]);
    expect(shownAfter).toEqual({
      requestId: withReason,
      action: "hold",
      workId: "work-7",
      reasonDigest: digestOf(rawReason),
      state: "removed",
      removedBy: actor,
      removedAtMs: nowMs,
    });
    expect("text" in shownAfter).toBe(false);
    expect(JSON.stringify(shownAfter)).not.toContain("Ada");
  } finally {
    fx.close();
  }
});

test("removes reason text for hold, stop, release and retry while leaving entries, digests and controls unchanged", async () => {
  let nowMs = 1_800_000_000_000;
  const fx = await openFixture({ hubNow: () => nowMs });
  try {
    const configPath = writeHubConfig(fx);
    const logged: string[] = [];
    const logger = createBoundedLogger({
      clock: {
        monotonicMs: () => nowMs,
        wallMs: () => nowMs,
        sample: () => 0,
        sleep: (_ms, signal) =>
          new Promise<"aborted" | "elapsed">((resolve) => {
            if (signal?.aborted) {
              resolve("aborted");
              return;
            }
            signal?.addEventListener("abort", () => resolve("aborted"), {
              once: true,
            });
          }),
      },
      writer: createJsonLinesWriter(async (text) => {
        for (const line of text.split("\n").filter(Boolean)) logged.push(line);
      }),
      events: ADMINISTRATION_LOG_EVENTS,
    });
    const { channel } = await mountAdmin(
      fx,
      () => nowMs,
      logAdministration(logger)[1],
    );
    await using _admin = channel;

    // Exercise all four control verbs in turn, proving each control's entry,
    // digest, read model and live effect stay unchanged after reason removal:
    // 1) hold blocks retry with work-stopped even after its reason is removed
    // 2) release clears the hold so the next retry succeeds even after its reason is removed
    // 3) retry grants one retry slot (0 -> 1) and keeps it after its reason is removed
    // 4) stop blocks retry with work-stopped even after its reason is removed
    const cases: readonly [Verb, string][] = [
      ["hold", "hold-secret: waiting on Bob's review"],
      ["release", "release-secret: Bob signed off"],
      ["retry", "retry-secret: Alice requested rerun"],
      ["stop", "stop-secret: Carol flagged incident"],
    ];

    const workEntries = () => {
      using anchor = new Database(anchorPath(fx), { readonly: true });
      return anchor
        .query(
          "SELECT seq,op_id,payload_digest,entry_digest FROM recovery_entry WHERE p='work' ORDER BY seq",
        )
        .all();
    };
    const remainingBudget = () =>
      fx.db
        .query<{ remaining: number }, []>(
          "SELECT remaining FROM work_order WHERE work_id='work-7'",
        )
        .get()?.remaining;

    const actor = userInfo().username;
    const seen: { requestId: string; reason: string }[] = [];

    for (const [verb, reason] of cases) {
      const requestId = await submitControl(fx, verb, reason, `key-${verb}`);
      seen.push({ requestId, reason });
      expect(evidenceOf(fx).includes(reason)).toBe(true);

      const showBefore = (await send(fx.handler(), "show", { requestId })).body
        .payload;
      const controlRowBefore = fx.db
        .query("SELECT * FROM control_request WHERE request_id=?")
        .get(requestId);
      const entriesBefore = workEntries();

      nowMs += 1_000;
      const expectedAt = nowMs;
      const first = await runAdminCli(configPath, [
        "reason",
        "remove",
        requestId,
      ]);
      expect(first).toEqual({
        requestId,
        action: verb,
        workId: "work-7",
        reasonDigest: digestOf(reason),
        state: "removed",
        alreadyRemoved: false,
        removedBy: actor,
        removedAtMs: expectedAt,
      });

      // Repeat call is idempotent and keeps original audit time and actor.
      nowMs += 500;
      const repeat = await runAdminCli(configPath, [
        "reason",
        "remove",
        requestId,
      ]);
      expect(repeat).toEqual({
        ...first,
        alreadyRemoved: true,
      });

      // Work recovery log entries, digests, control_request row and read model
      // are unchanged by removing the reason text.
      expect(workEntries()).toEqual(entriesBefore);
      expect(
        fx.db
          .query("SELECT * FROM control_request WHERE request_id=?")
          .get(requestId),
      ).toEqual(controlRowBefore);
      const showAfter = (await send(fx.handler(), "show", { requestId })).body
        .payload;
      expect(showAfter).toEqual(showBefore);
      expect(JSON.stringify(showAfter)).not.toContain(reason);

      // Durable audit record in directory event_record holds who, what and when
      // without the reason text.
      const auditRows = fx.db
        .query<{ occurred_ms: number; body: string }, [string]>(
          "SELECT occurred_ms,body FROM event_record WHERE p='directory' AND family='audit' AND entity=? AND binding='request-reason'",
        )
        .all(`request-reason:${requestId}`);
      expect(auditRows).toHaveLength(1);
      const [auditRow] = auditRows;
      expect(auditRow?.occurred_ms).toBe(expectedAt);
      expect(JSON.parse(auditRow?.body ?? "{}")).toEqual({
        version: 1,
        actor,
        action: "request-reason.remove",
        target: requestId,
        decision: "removing",
        recordedAtMs: expectedAt,
        revision: 1,
      });

      // Verify each control's live effect stays intact after reason removal.
      if (verb === "hold" || verb === "stop") {
        const blocked = await send(
          fx.handler(),
          "retry",
          requestPayload("retry", undefined, `blocked-by-${verb}`),
        );
        expect(blocked.body.payload.code).toBe("work-stopped");
      }
      if (verb === "release") {
        const holdDisposition = fx.db
          .query<{ disposition: string | null }, [string]>(
            "SELECT disposition FROM control_request WHERE request_id=?",
          )
          .get(seen[0]?.requestId ?? "")?.disposition;
        expect(holdDisposition).toBe("superseded");
      }
      if (verb === "retry") expect(remainingBudget()).toBe(1);
    }

    // None of the four reason texts remain anywhere: payload store, Hub DB,
    // WAL, recovery log, or structured server logs.
    await logger.idle();
    const joinedLogs = logged.join("\n");
    const anchorAll = contents(anchorPath(fx));
    const hubAll = contents(fx.config.databasePath);
    const hubFiles = files(fx.config.databasePath);
    for (const info of seen) {
      for (const store of [evidenceOf(fx), anchorAll, hubAll, hubFiles])
        expect(store.includes(info.reason)).toBe(false);
      expect(joinedLogs).not.toContain(info.reason);
      expect(joinedLogs).toContain(info.requestId);
    }
    const parsedLogs = logged.map((line) => JSON.parse(line));
    const adminLogs = parsedLogs.filter(
      (entry) => entry.event === "hub.administration",
    );
    expect(adminLogs.map((entry) => entry.fields)).toEqual(
      seen.flatMap(({ requestId }) =>
        ["removed", "already-removed"].map((outcome) => ({
          action: "request-reason-remove",
          actor,
          target: requestId,
          outcome,
        })),
      ),
    );
    for (const entry of adminLogs) expect(typeof entry.atMs).toBe("number");
  } finally {
    fx.close();
  }
});

test("after a restore from a backup taken before removal, the text does not come back and audit survives", async () => {
  let nowMs = 1_800_000_000_000;
  const fx = await openFixture({ hubNow: () => nowMs });
  try {
    const configPath = writeHubConfig(fx);
    const quarantinedReason = "retry: removed during post-restore quarantine";
    const quarantinedId = await submitControl(
      fx,
      "retry",
      quarantinedReason,
      "retry-quarantine",
    );
    const reason = "stop: private customer details before backup";
    const requestId = await submitControl(fx, "stop", reason, "stop-restore");

    // Take a backup BEFORE removal, while the reason text is still present.
    const backup = join(fx.dir, "backup-before-removal.sqlite");
    fx.db.query("VACUUM INTO ?").run(backup);
    expect(evidenceOf(fx).includes(reason)).toBe(true);

    const beforeShow = (await send(fx.handler(), "show", { requestId })).body
      .payload;
    const actor = userInfo().username;
    nowMs += 10_000;
    const removedAtMs = nowMs;

    {
      const { channel } = await mountAdmin(fx, () => nowMs);
      await using _admin = channel;
      const removed = await runAdminCli(configPath, [
        "reason",
        "remove",
        requestId,
      ]);
      expect(removed).toMatchObject({
        requestId,
        state: "removed",
        alreadyRemoved: false,
        removedBy: actor,
        removedAtMs,
      });
    }

    // Restore from the pre-removal backup (which puts the Hub in quarantine).
    await fx.reopen("restore", backup);
    expect(fx.hub().quarantine().active).toBe(true);
    const restoredConfig = writeHubConfig(fx);
    // Point config at the restored backup file that fx.reopen opened.
    const parsedConfig = JSON.parse(readFileSync(restoredConfig, "utf8"));
    parsedConfig.databasePath = backup;
    writeFileSync(restoredConfig, JSON.stringify(parsedConfig));

    // Mount administration on the restored (quarantined) Hub.
    const identity = await createHubIdentity({
      hub: fx.hub(),
      instance: fx.config.instance,
      signingKey: generateKeyPairSync("ed25519").privateKey,
      databasePath: fx.config.databasePath,
      onDefect: () => undefined,
      dashboardOrigin: "http://viewer.test",
      now: () => nowMs,
      frontSecret: FRONT_SECRET,
      random: randomBytes,
    });
    await using _restoredAdmin = await openAdministration(
      {
        databasePath: backup,
        instanceId: fx.config.instance.instanceId,
        fenceToken: fx.hub().fence.coordinatorFenceToken,
      },
      identity.administration,
      (cause) => {
        throw cause;
      },
    );

    // Even during post-restore quarantine, reason show reports removed and no text.
    const afterRestore = await runAdminCli(restoredConfig, [
      "reason",
      "show",
      requestId,
    ]);
    expect(afterRestore).toEqual({
      requestId,
      action: "stop",
      workId: "work-7",
      reasonDigest: digestOf(reason),
      state: "removed",
      removedBy: actor,
      removedAtMs,
    });
    expect(evidenceOf(fx).includes(reason)).toBe(false);
    expect(contents(backup).includes(reason)).toBe(false);
    expect(
      (await send(fx.handler(), "show", { requestId })).body.payload,
    ).toEqual(beforeShow);

    // The stop control is still in force after restore.
    const blocked = await send(
      fx.handler(),
      "retry",
      requestPayload("retry", undefined, "after-restore-retry"),
    );
    expect(blocked.body.payload.code).toBe("work-stopped");

    // Removing another request's reason also works while the Hub is quarantined.
    nowMs += 2_000;
    const removedInQuarantine = await runAdminCli(restoredConfig, [
      "reason",
      "remove",
      quarantinedId,
    ]);
    expect(removedInQuarantine).toEqual({
      requestId: quarantinedId,
      action: "retry",
      workId: "work-7",
      reasonDigest: digestOf(quarantinedReason),
      state: "removed",
      alreadyRemoved: false,
      removedBy: actor,
      removedAtMs: nowMs,
    });
    expect(evidenceOf(fx).includes(quarantinedReason)).toBe(false);
  } finally {
    fx.close();
  }
});

test("refuses every non-administrator caller and locks down the administration socket", async () => {
  const fx = await openFixture();
  try {
    const { channel } = await mountAdmin(fx, () => 1_800_000_000_000);
    await using _admin = channel;

    // Socket directory is owner-only (0700) and socket file is owner-only (0600).
    const adminDir = `${fx.config.databasePath}.admin`;
    const socketPath = administrationSocket(fx.config.databasePath);
    expect(statSync(adminDir).mode & 0o777).toBe(0o700);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    const requestId = await submitControl(
      fx,
      "stop",
      "stop: admin-only secret",
      "stop-authz",
    );

    // Wrong instanceId on the administration socket is refused.
    const wrongInstance = await fetch("http://administration/", {
      unix: socketPath,
      method: "POST",
      body: JSON.stringify({
        command: "reason-remove",
        requestId,
        instanceId: "other-instance",
        actor: "root",
      }),
    });
    expect(await wrongInstance.json()).toMatchObject({
      ok: false,
      code: "instance-mismatch",
    });

    // Missing or empty actor on reason-remove is refused.
    for (const badActor of [undefined, "", "bad\0actor", "bad\ud800actor"]) {
      const response = await fetch("http://administration/", {
        unix: socketPath,
        method: "POST",
        body: JSON.stringify({
          command: "reason-remove",
          requestId,
          instanceId: fx.config.instance.instanceId,
          ...(badActor === undefined ? {} : { actor: badActor }),
        }),
      });
      expect(await response.json()).toMatchObject({
        ok: false,
        code: "invalid-request",
      });
    }

    // So is a request ID that no request can have.
    for (const command of ["reason-show", "reason-remove"])
      for (const badId of [undefined, "", "bad\0id", "bad\ud800id"]) {
        const response = await fetch("http://administration/", {
          unix: socketPath,
          method: "POST",
          body: JSON.stringify({
            command,
            requestId: badId,
            instanceId: fx.config.instance.instanceId,
            actor: "operator",
          }),
        });
        expect(await response.json()).toEqual({
          ok: false,
          code: "invalid-request",
          reason: "invalid requestId",
        });
      }

    // Viewer feed and MCP endpoints expose no route or tool to read or remove reasons.
    for (const path of [
      "/feed/requests/reason",
      "/feed/requests/reason/show",
      "/feed/requests/reason/remove",
      "/feed/reason",
      "/admin/reason",
    ]) {
      const response = await fx.handler()(
        new Request(`https://viewer.invalid${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${tokens.cli}`,
          },
          body: JSON.stringify({ requestId }),
        }),
      );
      expect(response.status).toBe(404);
    }
    for (const toolName of [
      "hub_request_reason",
      "hub_request_reason_show",
      "hub_request_reason_remove",
      "hub_reason_remove",
    ]) {
      const response = await fx.handler()(
        new Request("https://viewer.invalid/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${tokens.mcp}`,
          },
          body: JSON.stringify(tool(toolName, { requestId })),
        }),
      );
      const body = (await response.json()) as {
        error?: unknown;
        result?: { isError?: unknown };
      };
      expect(body.error ?? body.result?.isError).toBeTruthy();
    }

    // Reason text is still intact after all unauthorized attempts.
    expect(await fx.hub().readRequestReason(requestId)).toEqual({
      ok: true,
      value: { state: "recorded", text: "stop: admin-only secret" },
    });
  } finally {
    fx.close();
  }
});

test("records the local account rather than a socket caller's asserted actor", async () => {
  const nowMs = 1_800_000_000_000;
  const fx = await openFixture({ hubNow: () => nowMs });
  try {
    const requestId = await submitControl(
      fx,
      "stop",
      "stop: trusted actor",
      "stop-trusted-actor",
    );
    const { channel } = await mountAdmin(fx, () => nowMs);
    await using _admin = channel;

    const response = await fetch("http://administration/", {
      unix: administrationSocket(fx.config.databasePath),
      method: "POST",
      body: JSON.stringify({
        command: "reason-remove",
        requestId,
        instanceId: fx.config.instance.instanceId,
        actor: "claimed-by-another-process",
      }),
    });
    expect(await response.json()).toMatchObject({
      ok: true,
      value: { removedBy: userInfo().username },
    });
  } finally {
    fx.close();
  }
});

test("reports missing or altered reason evidence clearly on show, and remove still purges it", async () => {
  const nowMs = 1_800_000_000_000;
  const fx = await openFixture({ hubNow: () => nowMs });
  try {
    const configPath = writeHubConfig(fx);
    const requestId = await submitControl(
      fx,
      "stop",
      "stop: original text",
      "stop-damaged",
    );

    {
      const { channel } = await mountAdmin(fx, () => nowMs);
      await using _admin = channel;

      const altered = Buffer.from("tampered text").toString("hex");
      inAnchor(fx, `UPDATE recovery_evidence SET bytes=x'${altered}'`);
      expect(
        await runAdminCli(configPath, ["reason", "show", requestId], 1),
      ).toStartWith("payload-digest-mismatch:");

      inAnchor(fx, "DELETE FROM recovery_evidence");
      expect(
        await runAdminCli(configPath, ["reason", "show", requestId], 1),
      ).toStartWith("payload-missing:");
    }

    // Reopen after direct anchor edits so the SQLite recovery log holds a fresh
    // fence on the modified file, then verify show still reports missing and
    // remove still records the purge marker and audit.
    await fx.reopen();
    const { channel: reopenedChannel } = await mountAdmin(fx, () => nowMs);
    await using _reopenedAdmin = reopenedChannel;

    expect(
      await runAdminCli(configPath, ["reason", "show", requestId], 1),
    ).toStartWith("payload-missing:");

    const removed = await runAdminCli(configPath, [
      "reason",
      "remove",
      requestId,
    ]);
    expect(removed).toMatchObject({
      requestId,
      state: "removed",
      alreadyRemoved: false,
      removedBy: userInfo().username,
      removedAtMs: nowMs,
    });
    expect(
      await runAdminCli(configPath, ["reason", "show", requestId]),
    ).toMatchObject({
      requestId,
      state: "removed",
      removedBy: userInfo().username,
      removedAtMs: nowMs,
    });

    // An altered text that is still there goes with the removal.
    const alteredId = await submitControl(
      fx,
      "hold",
      "hold: original text",
      "hold-altered",
    );
    const tampered = "tampered text of the hold";
    inAnchor(fx, "UPDATE recovery_evidence SET bytes=CAST(? AS BLOB)", [
      tampered,
    ]);
    await fx.reopen();
    const { channel: laterChannel } = await mountAdmin(fx, () => nowMs);
    await using _laterAdmin = laterChannel;
    expect(
      await runAdminCli(configPath, ["reason", "show", alteredId], 1),
    ).toStartWith("payload-digest-mismatch:");
    expect(evidenceOf(fx).includes(tampered)).toBe(true);
    expect(
      await runAdminCli(configPath, ["reason", "remove", alteredId]),
    ).toMatchObject({ state: "removed", alreadyRemoved: false });
    expect(evidenceOf(fx).includes(tampered)).toBe(false);
    expect(files(anchorPath(fx)).includes(tampered)).toBe(false);
  } finally {
    fx.close();
  }
});
