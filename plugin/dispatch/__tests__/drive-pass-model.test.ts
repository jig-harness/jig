/**
 * The model a dispatched drive pins onto its pass command: a provider
 * account's `accounts[].model` reaches the drive as the pass's own `--model`
 * (`withHarnessModel`), for every pass the drive runs — review rounds and
 * CI-repair rounds alike, which the driver keeps rather than replacing with
 * a consumer's `routing.subagents.ci_repair` alias
 * (`drive-pr-drive-pass-model.test.ts`).
 */

import { describe, expect, it } from "bun:test";

import type { LaunchRecord } from "../lib/launches.ts";
import { stageCommand } from "../run.ts";
import { record as launchRecord } from "./account-fixtures.ts";

/** The model a pass command line names, as `drive.ts` reads it. */
function namedModel(argv: readonly string[]): string | null {
  const at = argv.indexOf("--model");
  return at === -1 ? null : (argv[at + 1] ?? null);
}

const ACCOUNT: NonNullable<LaunchRecord["provider"]> = {
  harness: "claude-code",
  provider: "example",
  baseUrl: "https://gateway.example.test/anthropic",
  identity: "provider:example:0123456789ab",
};

function driveRecord(
  provider: NonNullable<LaunchRecord["provider"]> = ACCOUNT,
): LaunchRecord {
  return {
    ...launchRecord("20261214T100000Z-rearm01", "router").record,
    provider,
  };
}

describe("the model a dispatched drive pins", () => {
  it("pins the provider account's model on the drive's pass command", () => {
    const command = stageCommand(
      driveRecord({
        ...ACCOUNT,
        model: "deepseek/deepseek-v4.1-flash",
        contextWindow: 128000,
      }),
    );
    expect(namedModel(command.argv)).toBe("deepseek/deepseek-v4.1-flash");
    expect(command.model).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("names no model in a drive command for an account that pins none", () => {
    expect(namedModel(stageCommand(driveRecord()).argv)).toBeNull();
  });
});
