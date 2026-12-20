/** The audit's warning when the claim's start states and the dispatcher's differ. */
import { describe, expect, it } from "bun:test";
import {
  claimFromFindings,
  poolClaimFindings,
} from "../../../../packages/harness/src/skills/audit/lib/claim-fit.ts";
import { skillValidation } from "../../../../packages/harness/src/skills/audit/lib/section-validation.ts";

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
    expect(
      claimFromFindings({
        do_item: { claim_from: ["todo", "in_review"] },
        dispatch: { states: ["todo", "backlog"] },
      }),
    ).toEqual([
      {
        id: "rule:do_item.claim_from",
        severity: "warning",
        message:
          "do_item.claim_from and dispatch.states differ: the dispatcher picks up from backlog, which do_item.claim_from refuses, so those pickups are launched only to be refused; do_item.claim_from allows in_review, which dispatch.states never picks up from",
      },
    ]);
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

  it("reports nominal exclusions only when the factory lane is configured", () => {
    expect(servedClaimFindings({ do_item: { claim_from: ["todo"] } })).toEqual(
      [],
    );
    expect(
      servedClaimFindings({
        do_item: { claim_from: ["todo"] },
        dispatch: { identity: "factory" },
      }),
    ).toEqual([
      {
        id: "rule:dispatch.served.claim_from",
        severity: "warning",
        message:
          "do_item.claim_from excludes nominal served states triage, backlog: an item assigned in one waits until a person moves it, while a not-started child of an epic in an allowed state or in progress is released; native tracker mappings can change which assigned items this affects.",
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
