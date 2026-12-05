/**
 * A drive that parked on its account's refused sign-in (its park's window
 * `unauthorized`) leaves the account's sign-in problem, the one need that
 * asks a person to sign it in again; a usage wall and a provider account's
 * refusal leave none here.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountStartupNeeds } from "../lib/account-startup.ts";
import { recordSignInRefusal } from "../lib/drive-wall.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { entryFile, writeJsonFile } from "../../shared/gh-cache-storage.ts";
import { parseMs } from "../../shared/time.ts";

const NOW = parseMs("2026-12-05T10:00:00.000Z");

const SUBSCRIPTION: MachineAccount = {
  name: "main",
  vendor: "claude",
  configDir: "/accounts/main",
  identity: "person@example.invalid",
  maxPerAccount: 2,
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function stateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "drive-sign-in-wall-"));
  roots.push(root);
  return root;
}

test("a subscription account's refused sign-in raises the sign-in need once", () => {
  const root = stateRoot();
  const record = { vendor: "claude" as const, configDir: "/accounts/main" };
  expect(
    recordSignInRefusal(record, { window: "unauthorized" }, NOW, root),
  ).toBe(true);
  expect(
    recordSignInRefusal(record, { window: "unauthorized" }, NOW + 1_000, root),
  ).toBe(true);
  const needs = accountStartupNeeds([SUBSCRIPTION], root);
  expect(needs).toHaveLength(1);
  expect(needs[0]).toMatchObject({
    cause: "account-sign-in",
    act: "Do",
    target: "account main",
    since: "2026-12-05T10:00:00.000Z",
  });
  expect(needs[0]?.reason).toContain("Sign in again for main");
});

test("a subscription account's refused sign-in drops the cached sign-in probe", () => {
  // A successful probe is reused for ten minutes (`claude-sign-in.ts`);
  // without dropping it, the next launch over the wall this refusal writes
  // would be admitted on the stale success once the wall's backoff has
  // expired inside that window.
  const root = stateRoot();
  const record = { vendor: "claude" as const, configDir: "/accounts/main" };
  const dir = join(root, "claude-sign-in");
  const file = entryFile(dir, "claude", record.configDir);
  writeJsonFile(dir, file, { failure: null, at: NOW });
  expect(existsSync(file)).toBe(true);
  expect(
    recordSignInRefusal(record, { window: "unauthorized" }, NOW + 1_000, root),
  ).toBe(true);
  expect(existsSync(file)).toBe(false);
});

test("a usage wall or a provider account's refusal raises no sign-in need here", () => {
  const root = stateRoot();
  const record = { vendor: "claude" as const, configDir: "/accounts/main" };
  expect(recordSignInRefusal(record, { window: "weekly" }, NOW, root)).toBe(
    false,
  );
  expect(recordSignInRefusal(record, null, NOW, root)).toBe(false);
  expect(
    recordSignInRefusal(
      {
        ...record,
        provider: { provider: "openrouter", harness: "claude-code" },
      },
      { window: "unauthorized" },
      NOW,
      root,
    ),
  ).toBe(false);
  expect(accountStartupNeeds([SUBSCRIPTION], root)).toEqual([]);
});
