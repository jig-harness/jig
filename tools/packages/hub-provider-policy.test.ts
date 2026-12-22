// Scope: which provider names the Hub reads from `dispatch.allowed_providers`,
// and what it refuses.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROVIDER_PROFILE_HOSTS } from "../../packages/harness/src/shared/machine-file/provider-environment.ts";
import { providerPolicyOf } from "../../packages/hub/src/intake/github-provider-policy.ts";

const policy = (text: string) => providerPolicyOf({ isTruncated: false, text });
const listing = (providers: readonly string[]) =>
  policy(`dispatch: {allowed_providers: [${providers.join(", ")}]}`);

test("this repository's own configuration is a readable provider policy", () => {
  const file = join(import.meta.dir, "../../.config/jig.yaml");
  expect(policy(readFileSync(file, "utf8"))).toMatchObject({ ok: true });
});

test.each([
  ["anthropic", "openai", "melious", "opencode-go", "openscale"],
  Object.keys(PROVIDER_PROFILE_HOSTS),
  ["opencode", "opencode-go"],
])(
  "a list keeps each name that the dispatch policy uses (%s, %s, ...)",
  (...providers) => {
    expect(listing(providers)).toMatchObject({ ok: true, providers });
  },
);

test("an unknown name or an answer without the file's field permits nothing", () => {
  expect(listing(["openai", "opencode-gone"])).toEqual({
    ok: false,
    reason:
      'dispatch.allowed_providers names an unknown provider "opencode-gone".',
  });
  expect(providerPolicyOf(undefined)).toMatchObject({ ok: false });
  expect(providerPolicyOf(null)).toEqual({ ok: true, providers: null });
});
