// Scope: a restore of an older backup brings back no access that ended after
// it. The recovery log holds each sign-out, revocation and narrowed grant.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, readdirSync, rmSync } from "node:fs";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import {
  recoverAuthority,
  rehearseRestore,
} from "../../packages/hub/src/program/recovery.ts";
import { writeBackup } from "../../packages/hub/src/storage/backup.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";

const HOUR = 3_600_000;
const VIEWER = "front:alice@example.com";
const terms = {
  viewer: VIEWER,
  capabilities: ["work.read", "work.operate"],
  repositories: ["sample/widgets"],
  fleetScope: "none",
  lifetimeMs: 24 * HOUR,
  actor: "operator",
} as const;

/** A Hub with a signed-in viewer, its token and an enrolled host, and a backup
 * of that moment. */
async function installation() {
  const scratch = enrollmentScratch();
  const hub = await openHub(scratch, "hub");
  const ports = { log: hub.anchor, coordinator: hub.anchor };
  const { databasePath } = hub.config;
  const backup = `${databasePath}.backup`;
  const { principalId } = await hub.admin.allowViewer(terms);
  const { token, tokenId } = await hub.admin.issueToken({
    viewer: VIEWER,
    tokenClass: "human-cli",
    label: "laptop",
    lifetimeMs: HOUR,
  });
  const session = await hub.viewers.openSession(principalId);
  const cookie = { Cookie: `__Host-jig_session=${session.token}` };
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();

  async function ask(
    listener: "feed" | "auth",
    path: string,
    headers: Record<string, string>,
    body?: string,
  ) {
    const response = await fetch(
      `${hub.listeners[listener]?.origin}${path}`,
      body === undefined
        ? { method: path === "/auth/me" ? "GET" : "POST", headers }
        : {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
            body,
          },
    );
    const reply = (await response.json()) as {
      csrfToken?: string;
      payload?: { capabilities?: string[] };
    };
    return { status: response.status, ...reply };
  }
  const me = () => ask("auth", "/auth/me", cookie);

  return {
    hub,
    ports,
    backup,
    tokenId,
    /** What the session, the token and the host may still do. */
    async access() {
      const hello = await ask(
        "feed",
        "/feed/hello",
        { Authorization: `Bearer ${token}` },
        JSON.stringify({
          kind: "viewer.hello",
          v: 1,
          id: "hello",
          payload: { clientKind: "cli", protocolVersions: [1] },
        }),
      );
      return {
        session: (await me()).status,
        token: hello.payload?.capabilities ?? hello.status,
        host: await host.status().then(
          () => "enrolled",
          (error: Error) => error.message,
        ),
      };
    },
    async signOut() {
      const { csrfToken = "" } = await me();
      const left = await ask("auth", "/auth/logout", {
        ...cookie,
        Origin: ORIGIN,
        "X-Jig-Csrf": csrfToken,
      });
      expect(left.status).toBe(200);
    },
    revokeViewer: () =>
      hub.admin.revokeViewer({ viewer: VIEWER, actor: "operator" }),
    revokeHost: () => hub.admin.revokeHost({ hostId, actor: "operator" }),
    narrow: () =>
      hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] }),
    writeBackup: () =>
      writeBackup(hub.config, backup, (copy) => rehearseRestore(ports, copy)),
    putBack() {
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(databasePath + suffix, { force: true });
      copyFileSync(backup, databasePath);
    },
    files: () => readdirSync(scratch.directory),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

const all = {
  session: 200,
  token: ["work.operate", "work.read"],
  host: "enrolled",
};

test.each([
  ["a sign-out", "signOut", { session: 401 }],
  ["a viewer's revocation", "revokeViewer", { session: 401, token: 401 }],
  [
    "a host's revocation",
    "revokeHost",
    { host: "The credential is no longer active" },
  ],
  ["a narrowed grant", "narrow", { token: ["work.read"] }],
] as const)("a restored older backup keeps %s", async (_name, end, ended) => {
  await using installed = await installation();
  expect(await installed.access()).toEqual(all);
  await installed.writeBackup();
  await installed[end]();
  const left: object = { ...all, ...ended };
  expect<object>(await installed.access()).toEqual(left);
  // The host knows the Hub by its address.
  const port = Number(new URL(installed.hub.pin.hubUrl).port);
  await installed.hub.restart(port, "restore", installed.putBack);
  expect(installed.hub.hub.fence.recoveryEpoch).toBe(1);
  expect<object>(await installed.access()).toEqual(left);
});

// The log cannot show this: only applying the decision finds the changed row.
test("a copy that cannot take a missing decision is refused before the fence moves", async () => {
  await using installed = await installation();
  const { hub, ports, backup, files } = installed;
  await installed.writeBackup();
  await installed.revokeViewer();
  {
    using copy = new Database(backup);
    const changed = copy.run(
      "UPDATE credential SET expires_ms=expires_ms+1 WHERE credential_id=?",
      [installed.tokenId],
    );
    expect(changed.changes).toBe(1);
  }
  const before = await hub.anchor.readCoordinator("hub");
  assert(before.ok);
  const copy = { ...hub.config, databasePath: backup };
  const causes: unknown[] = [];
  const onFailure = (cause: unknown, context?: object) =>
    causes.push({ cause, context });
  await expect(
    recoverAuthority(
      { ...ports, onFailure },
      copy,
      createSystemClock(),
      "restore",
    ),
  ).rejects.toThrow("recovery-unsafe");
  // The rehearsal names the decision once, and its caller adds nothing.
  expect(causes).toMatchObject([
    {
      cause: { code: "invalid-database" },
      context: { partition: "directory" },
    },
  ]);
  expect(await hub.anchor.readCoordinator("hub")).toEqual(before);
  expect(await hub.hub.ready()).toBe(true);
  expect(files().filter((file) => file.includes("rehearsal"))).toEqual([]);
});
