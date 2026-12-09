/**
 * The model the outcome log's `ended` row reports: the one the pass's
 * command line names, whichever source chose it.
 */
import { describe, expect, it } from "bun:test";
import type { LaunchRecord } from "../lib/launches.ts";
import { launchedModel } from "../lib/pass-model.ts";

const ACCOUNT = {
  provider: "acme",
  harness: "opencode",
  baseUrl: null,
  identity: "x",
  model: "acme/big-model",
};

function record(fields: Record<string, unknown>): LaunchRecord {
  return {
    vendor: "claude-code",
    model: null,
    effort: null,
    headless: true,
    batchStageRoute: false,
    ...fields,
  } as unknown as LaunchRecord;
}

describe("launchedModel", () => {
  it("reports a provider account's own model for a re-arm", () => {
    expect(
      launchedModel(
        record({ action: "rearm", vendor: "opencode", provider: ACCOUNT }),
      ),
    ).toEqual({ model: "acme/big-model" });
  });

  it("reports a provider account's own model for a pickup whose route names none", () => {
    expect(
      launchedModel(
        record({ action: "pickup", vendor: "opencode", provider: ACCOUNT }),
      ),
    ).toEqual({ model: "acme/big-model" });
  });

  it("keeps the stage model a follow-up or steward record holds", () => {
    for (const action of ["followup", "steward"])
      expect(
        launchedModel(record({ action, model: "claude-sonnet-5-5" })),
      ).toEqual({ model: "claude-sonnet-5-5" });
  });

  it("says harness default, not unknown, when the command names no model", () => {
    for (const action of ["rearm", "takeover", "pickup"])
      expect(launchedModel(record({ action }))).toEqual({
        model: null,
        modelSource: "harness-default",
      });
  });
});
