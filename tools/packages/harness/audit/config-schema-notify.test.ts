import { expect, test } from "bun:test";
import { loadSchema } from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

test("documents the dispatch machine file's notification channels in the audit schema", () => {
  const channels = loadSchema().machineFields?.find(
    ({ path }) => path === "notify.channels",
  );
  expect(channels).toMatchObject({
    type: "list",
    items: {
      fields: {
        name: "string",
        kind: { type: "enum", values: ["webhook"] },
        url_env: "string",
        format: { type: "enum", values: ["text", "slack", "discord"] },
      },
      optional: ["format"],
    },
    read_by: ["dispatch"],
  });
});
