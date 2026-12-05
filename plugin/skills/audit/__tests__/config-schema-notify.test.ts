import { expect, test } from "bun:test";
import { WEBHOOK_FORMATS } from "../../../chat/webhook.ts";
import { notifyChannels } from "../../../dispatch/lib/notify-config.ts";
import { loadSchema } from "../scripts/lib/schema.ts";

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
        format: { type: "enum", values: [...WEBHOOK_FORMATS] },
      },
      optional: ["format"],
    },
    read_by: ["dispatch"],
  });
  for (const format of WEBHOOK_FORMATS)
    expect(
      notifyChannels({
        channels: [{ name: "phone", kind: "webhook", url_env: "HOOK", format }],
      }).ok,
    ).toBe(true);
});
