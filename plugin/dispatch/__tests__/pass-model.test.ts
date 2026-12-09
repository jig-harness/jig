/**
 * The model the outcome log's `ended` row reports: the one the pass's
 * command line names, whichever source chose it. The row takes a launch's
 * recorded model when the wrapper measured one, agrees with the command line
 * a pass builder constructs, and carries the persisted `modelSource` marker
 * through `parseLine`.
 */
import { describe, expect, it } from "bun:test";
import { endedRow, parseLine, type EndedRow } from "../lib/log.ts";
import type { LaunchRecord } from "../lib/launches.ts";
import { launchedModel } from "../lib/pass-model.ts";
import {
  pickupPassArgv,
  followupPassArgv,
  stewardPassArgv,
} from "../lib/session.ts";
import { record } from "./line-fixtures.ts";

const AT = "2026-11-03T16:30:00.000Z";

const ACCOUNT = {
  provider: "acme",
  harness: "opencode" as const,
  baseUrl: null,
  identity: "x",
  model: "acme/big-model",
};

function launch(fields: Record<string, unknown>): LaunchRecord {
  return {
    vendor: "claude",
    model: null,
    effort: null,
    headless: true,
    batchStageRoute: false,
    ...fields,
  } as unknown as LaunchRecord;
}

/** The model a command line names with its harness's own flag, or `null`. */
function namedBy(argv: readonly string[]): string | null {
  for (const flag of ["--model", "-m"]) {
    const at = argv.indexOf(flag);
    if (at !== -1) return argv[at + 1] ?? null;
  }
  return null;
}

describe("launchedModel", () => {
  it("reports the model a drive's launch exit recorded", () => {
    expect(
      launchedModel(launch({ action: "rearm", vendor: "claude" }), {
        model: "sonnet",
      }),
    ).toEqual({ model: "sonnet" });
    expect(launchedModel(launch({ action: "rearm" }), { model: null })).toEqual(
      { model: null, modelSource: "harness-default" },
    );
  });

  it("does not guess a drive's model from its account when nothing measured it", () => {
    // A drive's model is the driver's own decision, which only its reported
    // exit can say. The account's model is not what the pass necessarily runs
    // on, so a launch with no measured exit reports "not recorded".
    expect(
      launchedModel(
        launch({ action: "rearm", vendor: "opencode", provider: ACCOUNT }),
      ),
    ).toEqual({ model: null });
  });

  it("reports the account's model when a drive's exit measured it", () => {
    expect(
      launchedModel(
        launch({ action: "rearm", vendor: "opencode", provider: ACCOUNT }),
        { model: "acme/big-model" },
      ),
    ).toEqual({ model: "acme/big-model" });
  });

  it("does not claim a harness default for a drive whose exit measured nothing", () => {
    // A drive's model comes from its driver, which a row from before the exit
    // recorded it cannot show; `null` must mean "not recorded", not "none".
    expect(launchedModel(launch({ action: "rearm" }))).toEqual({ model: null });
  });

  it("agrees with the command line a pickup pass builds", () => {
    for (const fields of [
      { model: "claude-sonnet-5-5", batchStageRoute: true },
      { model: "claude-sonnet-5-5" },
      { model: null },
    ]) {
      const r = launch({ action: "pickup", ...fields });
      const argv = pickupPassArgv(r, []);
      // The prompt is the command's last word; the model is named before it.
      expect(launchedModel(r).model).toBe(namedBy(argv.slice(0, -1)));
    }
  });

  it("agrees with the command line follow-up and steward passes build", () => {
    for (const action of ["followup", "steward"] as const) {
      const r = launch({ action, model: "claude-sonnet-5-5" });
      const argv =
        action === "followup"
          ? followupPassArgv(r, [])
          : stewardPassArgv(r, []);
      // The prompt is the command's last word; the model is named before it.
      expect(namedBy(argv.slice(0, -1))).toBe("claude-sonnet-5-5");
      expect(launchedModel(r).model).toBe("claude-sonnet-5-5");
    }
  });

  it("substitutes the account's model for an OpenCode route on another provider", () => {
    const r = launch({
      action: "pickup",
      vendor: "opencode",
      provider: ACCOUNT,
      model: "other/model",
    });
    const argv = pickupPassArgv(r, []);
    expect(namedBy(argv.slice(0, -1))).toBe("acme/big-model");
    expect(launchedModel(r).model).toBe("acme/big-model");
  });

  it("reports an interactive pickup's route model", () => {
    expect(
      launchedModel(
        launch({ action: "pickup", headless: false, model: "claude-opus-5" }),
      ),
    ).toEqual({ model: "claude-opus-5" });
  });
});

describe("the ended row's model", () => {
  it("carries the model and its harness-default marker through parseLine", () => {
    const ended = record(
      { action: "pickup", vendor: "claude" },
      {
        kind: "ended",
        exit: { at: AT, code: 0, signal: null },
        process: null,
      },
    );
    ended.result = "done";
    const row: EndedRow = endedRow(
      ended,
      AT,
      { takenOver: false, merged: null },
      null,
    );
    expect(row).toMatchObject({ model: null, modelSource: "harness-default" });
    expect(parseLine(JSON.stringify(row))).toMatchObject({
      model: null,
      modelSource: "harness-default",
    });
  });

  it("reports the model the launch's exit recorded", () => {
    const ended = record(
      { action: "pickup", vendor: "opencode" },
      {
        kind: "ended",
        exit: { at: AT, code: 0, signal: null, model: "acme/big-model" },
        process: null,
      },
    );
    ended.result = "done";
    const row = endedRow(ended, AT, { takenOver: false, merged: null }, null);
    expect(row.model).toBe("acme/big-model");
    expect(row.modelSource).toBeUndefined();
  });

  it("does not claim a drive's account model on a row whose exit recorded none", () => {
    // A drive that died without publishing an exit never measured its pass
    // model: the row says "not recorded", as a drive with no account model does.
    const died = record(
      { action: "rearm", vendor: "opencode", provider: ACCOUNT },
      {
        kind: "died",
        reason: "it stopped",
        process: {
          hostId: "",
          host: "h",
          bootId: "b",
          pid: 1,
          start: "s",
          claimedAt: AT,
        },
      },
    );
    const row = endedRow(died, AT, { takenOver: false, merged: null }, 1);
    expect(row.model).toBeNull();
    expect(row.modelSource).toBeUndefined();
  });
});
