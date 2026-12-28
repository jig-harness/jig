// A test takes away the databases it made on the test server, and no other.
import { expect, test } from "bun:test";
import { openSession } from "../../packages/hub/src/storage/postgres/session.ts";
import { standstill } from "../../packages/hub/src/storage/postgres/standstill.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { ownDatabases } from "./postgres-own-databases.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const nameOf = (url: URL) => url.pathname.slice(1);

test("a server without the mark of a disposable one is refused", () => {
  const sent: string[] = [];
  for (const other of [
    "postgres://hub@127.0.0.1:5432/hub",
    "postgres://hub@database.example:5432/jig_hub_test",
  ])
    expect(() => ownDatabases(other, (text) => sent.push(text))).toThrow(
      HubFixtureError,
    );
  expect(sent).toEqual([]);
});

test.skipIf(!address)(
  "a database that this process did not make stays",
  async () => {
    await using other = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const admin = openSession(
      { url: address ?? "", timeoutMs: 60_000 },
      standstill(60_000, false),
    );
    const known = () =>
      admin
        .send("SELECT datname::text AS name FROM pg_database")
        .map(({ name }) => name);
    try {
      const own = ownDatabases(address ?? "", (text) => admin.send(text));
      const [first, second] = [
        own.copyOf("template0"),
        own.copyOf("template0"),
      ].map(nameOf);
      expect(known()).toEqual(expect.arrayContaining([first, second]));
      expect(() => own.drop(nameOf(other.url))).toThrow(HubFixtureError);
      own.drop(first ?? "");
      expect(known()).not.toContain(first);
      expect(known()).toContain(second);
      own.dropAll();
      expect(known()).not.toContain(second);
      expect(known()).toContain(nameOf(other.url));
    } finally {
      admin.close();
    }
  },
  60_000,
);
