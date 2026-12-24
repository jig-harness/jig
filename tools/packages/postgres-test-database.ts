import { SQL } from "bun";
import { HubFixtureError } from "./hub-server-data.ts";

async function adminSession<T>(
  url: URL,
  query: (sql: SQL) => Promise<T>,
): Promise<T> {
  const sql = new SQL(url, { max: 1, connectionTimeout: 5 });
  try {
    await sql`SET statement_timeout = '15s'`;
    return await query(sql);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

/** The address, when it is of a server that only tests use. */
export function disposableServer(address: string): URL {
  const admin = new URL(address);
  if (
    admin.hostname !== "127.0.0.1" ||
    admin.pathname !== "/jig_hub_test" ||
    admin.search
  )
    throw new HubFixtureError(
      "The test requires the disposable local jig_hub_test database's server",
    );
  return admin;
}

/** Share only cluster roles. Each test owns its database and opens its own
 * connections, so provisioning, WAL and permissions cannot affect another. */
export async function disposableDatabase(
  address: string,
  kind: "walk" | "recovery" | "storage",
  roles: readonly string[],
  /** A locale other than the server's own. */
  locale?: "C",
) {
  const admin = disposableServer(address);
  const name = `jig_${kind}_${crypto.randomUUID().replaceAll("-", "")}`;
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const owner = new SQL(url, { max: 1, connectionTimeout: 5 });

  // DROP is idempotent and uses a separate connection even if closing the
  // owner fails. A failed DROP can be retried by a subsequent disposal.
  let disposal: Promise<void> | undefined;
  const dispose = () => {
    disposal ??= (async () => {
      try {
        await owner.close({ timeout: 1 });
      } finally {
        await adminSession(admin, (sql) =>
          sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).simple(),
        );
      }
    })().catch((error) => {
      disposal = undefined;
      throw error;
    });
    return disposal;
  };

  try {
    await adminSession(admin, async (sql) => {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('jig_test_roles'))`;
        for (const role of roles) {
          const [known] =
            await tx`SELECT 1 FROM pg_roles WHERE rolname=${role}`;
          if (!known) await tx.unsafe(`CREATE ROLE ${role} LOGIN`).simple();
        }
      });
      // template0 never accepts connections and has no test data.
      const order = locale ? ` ENCODING 'UTF8' LOCALE '${locale}'` : "";
      await sql
        .unsafe(`CREATE DATABASE ${name} TEMPLATE template0${order}`)
        .simple();
    });
    return {
      owner,
      url,
      login(role: string) {
        const login = new URL(url);
        login.username = role;
        login.password = "";
        return login;
      },
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
