import { expect, test } from "bun:test";
import { credentialSettings } from "../../../../packages/harness/src/shared/machine-file/provider-account.ts";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const schema = loadSchema();
const profiles = schema.machineFields?.find(
  ({ path }) => path === "provider_profiles",
);

function audit(value: unknown) {
  if (profiles === undefined)
    throw new Error("provider_profiles is undeclared");
  return checkConfig(
    { provider_profiles: value },
    { ...schema, fields: [profiles] },
  );
}

const valid = {
  messages: {
    protocol: "anthropic-messages",
    credential_env: "ANTHROPIC_AUTH_TOKEN",
    allowed_hosts: ["api.openscale.so"],
  },
  responses: {
    protocol: "openai-responses",
    credential_env: "OPENAI_API_KEY",
    allowed_hosts: ["api.openscale.so"],
  },
};

test("declares the compatible provider profile contract in the audit schema", () => {
  expect(profiles).toMatchObject({
    type: "map",
    values_type: {
      type: "map",
      fields: {
        protocol: {
          type: "enum",
          values: ["anthropic-messages", "openai-responses"],
        },
        credential_env: {
          type: "enum",
          values: ["ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY"],
        },
        allowed_hosts: { type: "list", items: "string", nonempty: true },
      },
    },
    read_by: ["dispatch"],
    // `next` until the release stamps the version it ships in.
    since: expect.stringMatching(/^(next|\d+\.\d+\.\d+)$/),
  });
  expect(audit(valid)).toEqual([]);
  expect(credentialSettings({ provider_profiles: valid }).ok).toBe(true);
});

test("checks nested profile values against the schema and the machine loader", () => {
  for (const profile of [
    { ...valid.messages, protocol: "openai-chat" },
    { ...valid.messages, allowed_hosts: [] },
    { ...valid.messages, allowed_hosts: undefined },
    { ...valid.messages, unexpected: true },
  ]) {
    expect(audit({ messages: profile })).not.toEqual([]);
    expect(
      credentialSettings({ provider_profiles: { messages: profile } }).ok,
    ).toBe(false);
  }
  expect(
    audit({
      messages: { ...valid.messages, credential_env: "OPENAI_API_KEY" },
    }),
  ).toEqual([]);
  expect(
    credentialSettings({
      provider_profiles: {
        messages: { ...valid.messages, credential_env: "OPENAI_API_KEY" },
      },
    }).ok,
  ).toBe(false);
});
