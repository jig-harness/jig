// Scope: what the tests of an export share: its calls, a whole one, a busy Hub
// and the kinds of damage.
import { expect } from "bun:test";
import type {
  ExportCollection,
  LeftOut,
  Withheld,
} from "../../packages/protocol/src/hub-export.ts";
import type { Scratch, TestHub } from "./hub-enrollment-fixture.ts";
import { seedLiveSize } from "./hub-live-size-fixture.ts";
import { enrollHost } from "./hub-viewer-inbox-fixture.ts";
import { ask, bearer, frame, HOUR, terms } from "./hub-viewer-requests.ts";
import { openWork, SECRETS, storeWork, WIDGETS } from "./hub-work-fixture.ts";

export type Row = Readonly<Record<string, unknown>>;
export type Capabilities = NonNullable<
  Parameters<TestHub["admin"]["issueToken"]>[0]["capabilities"]
>;
export const BOTH = [WIDGETS.repoId, SECRETS.repoId];
export const EVERYTHING = {
  ...terms,
  capabilities: [
    "work.read",
    "health.read",
    "fleet.read",
    "hub.export",
    "teams.configure",
  ],
  repositories: BOTH,
  fleetScope: "all",
} as const;

export async function tokenOf(
  hub: TestHub,
  viewer: string,
  capabilities?: Capabilities,
  repositories?: readonly string[],
) {
  const { token, tokenId } = await hub.admin.issueToken({
    viewer,
    tokenClass: viewer.startsWith("service:") ? "service-read" : "human-cli",
    label: "exporter",
    lifetimeMs: 2 * HOUR,
    capabilities,
    repositories,
  });
  return { token, tokenId, headers: bearer(token) };
}

export const start = (
  hub: TestHub,
  headers: Record<string, string>,
  collections?: readonly ExportCollection[],
) =>
  ask(
    hub,
    "feed",
    "/feed/export/start",
    headers,
    frame("export.start", collections ? { collections } : {}),
  );
export const page = (
  hub: TestHub,
  headers: Record<string, string>,
  cursor: string,
) =>
  ask(
    hub,
    "feed",
    "/feed/export/page",
    headers,
    frame("export.page", { cursor }),
  );
export interface Header {
  readonly exportId: string;
  readonly collections: readonly ExportCollection[];
  readonly leftOut: readonly string[];
  readonly withheld?: readonly Withheld[];
  readonly nextCursor: string;
}
export interface Rows {
  readonly rows: readonly {
    readonly collection: ExportCollection;
    readonly row: Row;
  }[];
  readonly leftOut: readonly LeftOut[];
  readonly nextCursor: string | null;
}

/** The whole export of this token, and each page of it as it was sent. */
export async function exported(
  hub: TestHub,
  headers: Record<string, string>,
  collections?: readonly ExportCollection[],
) {
  const begun = await start(hub, headers, collections);
  expect(begun).toMatchObject({ status: 200 });
  const header = begun.payload as unknown as Header;
  const pages: Rows[] = [];
  for (let cursor: string | null = header.nextCursor; cursor; ) {
    const read = await page(hub, headers, cursor);
    expect(read).toMatchObject({ status: 200 });
    const rows = read.payload as unknown as Rows;
    pages.push(rows);
    cursor = rows.nextCursor;
  }
  const rows = pages.flatMap((one) => one.rows);
  const leftOut = pages.flatMap((one) => one.leftOut);
  const of = (collection: ExportCollection) =>
    rows.filter((one) => one.collection === collection).map(({ row }) => row);
  return { header, pages, leftOut, of, text: JSON.stringify([header, pages]) };
}

/** A Hub of a busy one's size, whose machines are enrolled. */
export async function openBusy(
  scratch: Scratch,
  onLeftOut?: (leftOut: LeftOut) => void,
) {
  const hub = await openWork(scratch, {
    ...(onLeftOut ? { onLeftOut } : {}),
    settings: {
      dashboardOrigin: "https://hub.example.test",
      signingKeyFile: "/etc/jig/marked-signing-key",
      databaseUrlFile: "/etc/jig/marked-database-url",
      listeners: { feed: { path: "/run/jig/marked.sock" } },
      oidc: {
        issuer: "https://company.example.test",
        clientSecretFile: "/etc/jig/marked-client-secret",
      },
    },
  });
  seedLiveSize(hub, scratch.clock.now());
  const runner = await enrollHost(hub, scratch, BOTH);
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    db.run("UPDATE attempt SET host_id=? WHERE p='work'", [runner.hostId]);
    // Most of the ended work is too old for an export, which keeps it short.
    db.run(
      `UPDATE source_item SET closed_ms=closed_ms-${1_000 * HOUR} WHERE closed_ms<?`,
      [scratch.clock.now() - 40 * HOUR],
    );
  });
  await hub.admin.allowViewer(EVERYTHING);
  return { hub, runner };
}

export const DAMAGE = {
  "an offer that no longer parses": [
    `UPDATE offer SET payload='{' WHERE work_id=?`,
  ],
  "an offer without its content": [
    `UPDATE offer SET payload='{}' WHERE work_id=?`,
  ],
  "the evidence of a launch": [
    `UPDATE effect SET evidence='{' WHERE work_id=? AND attempt_no=2 AND effect_kind='launch'`,
  ],
  "a launch that no longer parses": [
    `UPDATE effect SET target_body='{' WHERE work_id=? AND attempt_no=2 AND effect_kind='launch'`,
    2,
  ],
  "a launch without its content": [
    `UPDATE effect SET target_body='null' WHERE work_id=? AND attempt_no=2 AND effect_kind='launch'`,
    2,
  ],
  "a report that no longer parses": [
    `UPDATE observation SET details='{' WHERE work_id=? AND attempt_no=2`,
    2,
  ],
} as const satisfies Record<string, readonly [string, number?]>;
