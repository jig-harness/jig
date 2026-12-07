/** The audit's warning when the claim's start states and the dispatcher's differ. */
import { describe, expect, it } from "bun:test";
import {
  claimFromFindings,
  poolClaimFindings,
} from "../scripts/lib/claim-fit.ts";
import { skillValidation } from "../scripts/lib/section-validation.ts";

const servedClaimFindings = (config: Record<string, unknown>) =>
  skillValidation(config, ".config/jig.yaml", import.meta.dir).filter(
    ({ id }) => id === "rule:dispatch.served.claim_from",
  );

describe("claimFromFindings", () => {
  it("says nothing without a claim restriction or when it matches the default", () => {
    expect(claimFromFindings({})).toEqual([]);
    expect(claimFromFindings({ do_item: { claim_from: ["todo"] } })).toEqual(
      [],
    );
    expect(claimFromFindings({ dispatch: { states: ["todo"] } })).toEqual([]);
  });

  it("compares the claim with the default dispatch state when states are unset", () => {
    const [finding] = claimFromFindings({
      do_item: { claim_from: ["backlog"] },
    });
    expect(finding?.message).toContain("picks up from todo");
    expect(finding?.message).toContain("allows backlog");
  });

  it("says nothing when they name the same states", () => {
    expect(
      claimFromFindings({
        do_item: { claim_from: ["todo", "backlog"] },
        dispatch: { states: ["backlog", "todo"] },
      }),
    ).toEqual([]);
  });

  it("warns, naming each difference, when they differ", () => {
    const [finding, ...rest] = claimFromFindings({
      do_item: { claim_from: ["todo", "in_review"] },
      dispatch: { states: ["todo", "backlog"] },
    });
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      id: "rule:do_item.claim_from",
      severity: "warning",
    });
    expect(finding?.message).toContain("picks up from backlog");
    expect(finding?.message).toContain("allows in_review");
  });
});

describe("servedClaimFindings", () => {
  it("says nothing when claims allow all served states or have no restriction", () => {
    expect(servedClaimFindings({})).toEqual([]);
    expect(
      servedClaimFindings({
        do_item: { claim_from: ["triage", "backlog", "todo"] },
        dispatch: { states: ["todo"] },
      }),
    ).toEqual([]);
  });

  it("reports excluded served states even without dispatch.states", () => {
    expect(servedClaimFindings({ do_item: { claim_from: ["todo"] } })).toEqual([
      {
        id: "rule:dispatch.served.claim_from",
        severity: "warning",
        message:
          "do_item.claim_from excludes triage, backlog from served pickups.",
      },
    ]);
  });
});

describe("poolClaimFindings", () => {
  it("says nothing unless both lists are set, or when the claim allows every pool state", () => {
    expect(
      poolClaimFindings({ dispatch: { pool: { states: ["todo"] } } }),
    ).toEqual([]);
    expect(
      poolClaimFindings({
        do_item: { claim_from: ["todo", "backlog"] },
        dispatch: { pool: { states: ["todo"] } },
      }),
    ).toEqual([]);
  });

  it("warns, naming each pool state the claim refuses", () => {
    expect(
      poolClaimFindings({
        do_item: { claim_from: ["todo"] },
        dispatch: { pool: { states: ["todo", "backlog"] } },
      }),
    ).toEqual([
      {
        id: "rule:dispatch.pool.states",
        severity: "warning",
        message:
          "dispatch.pool.states names backlog, which do_item.claim_from refuses, so every pickup from there is launched only to be refused",
      },
    ]);
  });
});
