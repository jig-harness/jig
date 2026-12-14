import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { systemClock } from "../../shared/clock.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  directory,
  type JoinGrant,
  loadIdentity,
} from "../core/host-enrollment.ts";
import {
  approveJoin,
  findJoin,
  listHosts,
  revokeHost,
} from "../core/host-operations.ts";
import { HOST_ID, JOIN_CODE } from "../core/host-wire.ts";
import { runUnit, type UnitContext } from "../core/unit.ts";
import { createStorage } from "../storage/storage.ts";
import { configuredHubUid, runningUid } from "./account.ts";
import { type BACKUP_JOB, backupEnrollment, DATABASE_FILE } from "./backup.ts";
import { processObservability } from "./observability.ts";
import {
  checkPrivate,
  defaultSettingsPath,
  readHubSettings,
} from "./settings.ts";
import { type HubSqlite, openHubSqlite } from "./sqlite.ts";

export type EnrollmentAction =
  | {
      action: "approve";
      code: string;
      settings?: string | undefined;
      fingerprint?: string | undefined;
      deny: boolean;
    }
  | { action: "revoke"; host: string; settings?: string | undefined }
  | { action: "status"; settings?: string | undefined; json: boolean }
  | { action: typeof BACKUP_JOB; settings?: string | undefined };

async function approvalAnswer(
  fingerprint: string | undefined,
): Promise<string | null> {
  if (fingerprint !== undefined) return fingerprint;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await prompt.question(
      "Enter the fingerprint shown on the joining host to approve it: ",
    );
  } finally {
    prompt.close();
  }
}

async function approve(
  input: Extract<EnrollmentAction, { action: "approve" }>,
  storage: ReturnType<typeof createStorage>,
  context: UnitContext,
  actor: string,
): Promise<Outcome<void>> {
  const code = input.code.toUpperCase();
  if (!JOIN_CODE.test(code))
    return failed("invalid-code", "the code must contain eight join symbols");
  const run = directory(storage, context);
  const row = await run(findJoin, { code, now: currentMs() });
  if (!row.ok) return row;
  if (!row.value || row.value.grant || row.value.refused)
    return failed(
      "join-unavailable",
      "the join is expired, used, approved or refused",
    );
  const identity = await loadIdentity(storage, context);
  if (!identity.ok) return identity;
  const { request, address, expiresAt } = row.value;
  const { repositories, queues, name, user, machineId, version, publicKey } =
    request;
  const scope = { repositories, queues };
  const expected = identity.value.fingerprint;
  console.log(
    JSON.stringify(
      {
        name,
        user,
        machineId,
        address,
        version,
        fingerprint: expected,
        ...scope,
      },
      null,
      2,
    ),
  );
  const supplied = input.deny ? "" : await approvalAnswer(input.fingerprint);
  if (supplied === null)
    return failed(
      "fingerprint-required",
      "approve requires --fingerprint in a non-interactive session",
    );
  const accepted = supplied.trim().toLowerCase() === expected;
  const grantBody: JoinGrant = { code, publicKey, scope, expiresAt };
  const grant = accepted ? await identity.value.signGrant(grantBody) : null;
  const recorded = await run(approveJoin, {
    code,
    now: currentMs(),
    actor,
    grant,
    refused: input.deny,
    scope,
    fingerprint: expected,
  });
  if (!recorded.ok) return recorded;
  if (!recorded.value)
    return failed(
      "join-unavailable",
      "the join expired or changed during approval",
    );
  if (input.deny) {
    console.log("Join refused.");
    return ok(undefined);
  }
  if (!accepted)
    return failed(
      "fingerprint-mismatch",
      "the supplied fingerprint differs from the hub's identity",
    );
  console.log("Join approved.");
  return ok(undefined);
}

function openAdmin(
  action: EnrollmentAction,
): Outcome<{ sqlite: HubSqlite; actor: string }> {
  const settings = readHubSettings(action.settings ?? defaultSettingsPath());
  if (!settings.ok) return settings;
  const account = configuredHubUid(settings.value);
  if (!account.ok) return account;
  const uid = runningUid();
  if (uid !== account.value)
    return failed(
      "wrong-user",
      `this command runs as the configured hub user (${settings.value.user})`,
    );
  const kept = checkPrivate(settings.value, { uid });
  if (!kept.ok) return kept;
  const opened = openHubSqlite(join(settings.value.database, DATABASE_FILE));
  return opened.ok
    ? ok({ sqlite: opened.value, actor: settings.value.user })
    : opened;
}

async function revoke(
  input: Extract<EnrollmentAction, { action: "revoke" }>,
  storage: ReturnType<typeof createStorage>,
  context: UnitContext,
  actor: string,
): Promise<Outcome<void>> {
  if (!HOST_ID.test(input.host))
    return failed("invalid-host", "use the host id from jig hub status");
  const revoked = await directory(storage, context)(revokeHost, {
    host: input.host,
    now: currentMs(),
    actor,
  });
  if (!revoked.ok) return revoked;
  if (!revoked.value)
    return failed("host-unavailable", "the host is absent or already revoked");
  console.log(
    "Host revoked. This does not stop its dispatcher: if it still runs, run `jig uninstall dispatch --machine --yes` on that host, or it keeps reading shared budgets uncounted.",
  );
  return ok(undefined);
}

async function showStatus(
  input: Extract<EnrollmentAction, { action: "status" }>,
  storage: ReturnType<typeof createStorage>,
  context: UnitContext,
): Promise<Outcome<void>> {
  const identity = await loadIdentity(storage, context);
  if (!identity.ok) return identity;
  const hosts = await directory(storage, context)(listHosts, null);
  if (!hosts.ok) return hosts;
  const status = {
    fingerprint: identity.value.fingerprint,
    hosts: hosts.value.map(
      ({ host, request, scope, expiresAt, revokedAt }) => ({
        host,
        name: request.name,
        scope,
        expiresAt,
        revokedAt,
      }),
    ),
  };
  if (input.json) console.log(JSON.stringify(status));
  else {
    console.log(`Hub fingerprint ${status.fingerprint}`);
    for (const { host, name, scope, expiresAt, revokedAt } of status.hosts)
      console.log(
        `${host} ${name} ${revokedAt === null ? `expires ${isoFromMs(expiresAt)}` : "revoked"} ${JSON.stringify(scope)}`,
      );
  }
  return ok(undefined);
}

async function backup(
  sqlite: HubSqlite,
  storage: ReturnType<typeof createStorage>,
  context: UnitContext,
): Promise<Outcome<void>> {
  const identity = await loadIdentity(storage, context);
  if (!identity.ok) return identity;
  const copied = backupEnrollment(sqlite);
  if (!copied.ok) return copied;
  console.log(copied.value);
  return ok(undefined);
}

export async function enrollmentCommand(
  input: EnrollmentAction,
): Promise<number> {
  const opened = openAdmin(input);
  const prefix = `jig hub ${input.action}`;
  if (!opened.ok) {
    console.error(`${prefix}: ${opened.failure.reason}`);
    return 1;
  }
  const { sqlite, actor } = opened.value;
  const storage = createStorage(sqlite.db, sqlite);
  try {
    // Approval may wait for a person but the stored code expires on its own.
    const result = await runUnit(
      { clock: systemClock, observability: processObservability() },
      { name: prefix, timeoutMs: 10 * 60_000 },
      async (context): Promise<Outcome<void>> => {
        switch (input.action) {
          case "approve":
            return approve(input, storage, context, actor);
          case "revoke":
            return revoke(input, storage, context, actor);
          case "status":
            return showStatus(input, storage, context);
          case "backup":
            return backup(sqlite, storage, context);
        }
      },
    );
    if (result.ok) return 0;
    console.error(`${prefix}: ${result.failure.reason}`);
    return 1;
  } finally {
    sqlite.close();
  }
}
