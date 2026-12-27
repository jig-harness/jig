// Scope: many databases on the disposable test server for one process, which
// takes away the ones it made and no other.
import { HubFixtureError } from "./hub-server-data.ts";
import { disposableServer } from "./postgres-test-database.ts";

export function ownDatabases(address: string, run: (text: string) => unknown) {
  const server = disposableServer(address);
  // Only what is in here goes. A search of the server could find another's.
  const made = new Set<string>();
  function drop(name: string) {
    if (!made.has(name))
      throw new HubFixtureError("This process didn't make that database");
    run(`DROP DATABASE ${name} WITH (FORCE)`);
    made.delete(name);
  }
  return {
    /** The address of a new copy of `template`. */
    copyOf(template: string): URL {
      const name = `jig_storage_${crypto.randomUUID().replaceAll("-", "")}`;
      run(`CREATE DATABASE ${name} TEMPLATE ${template}`);
      made.add(name);
      const url = new URL(server);
      url.pathname = `/${name}`;
      return url;
    },
    drop,
    dropAll() {
      for (const name of [...made]) drop(name);
    },
  };
}
