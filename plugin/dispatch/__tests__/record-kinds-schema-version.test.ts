import { expect, test } from "bun:test";
import { RECORD_KINDS } from "../../shared/records/registry.ts";
import { SCHEMA_VERSION } from "../lib/state.ts";

test("every record kind stored in the dispatcher's state database states the schema version the code writes", () => {
  const tables = RECORD_KINDS.filter(
    (k) =>
      k.table !== undefined &&
      k.at === "~/.local/state/jig/dispatch/state.sqlite",
  );
  expect(tables.length).toBeGreaterThan(0);
  for (const kind of tables) expect(kind.version).toBe(SCHEMA_VERSION);
});
