import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type HubAdmissionVectors,
  type HubControl,
  type HubScenario,
  parseHubAdmissionVectors,
  type SafetyRule,
  safetyViolations,
} from "./hub-admission-vectors.ts";

const VECTORS_PATH = resolve(
  import.meta.dir,
  "../../formal/vectors/hub-admission.json",
);

const raw: unknown = JSON.parse(readFileSync(VECTORS_PATH, "utf8"));
const vectors: HubAdmissionVectors = parseHubAdmissionVectors(raw);

const REQUIRED_SCENARIOS = [
  "successful_launch",
  "lost_reply_crash_recover",
  "duplicate_receipt",
  "stale_grant_race",
  "revoked_lease_cannot_reserve",
  "reclaimed_attempt_number",
  "widened_grant_live_lease",
  "incarnation_fence",
  "quarantine",
  "competing_attempts",
  "two_effects_one_attempt",
  "rival_after_lease_expiry",
  "uncertain_bare_read",
  "runtime_fence_after_launch",
  "runtime_fence_before_launch",
  "escalate_operator_resolution",
  "late_result_older_attempt",
] as const;

/** The safety rule each deliberate fault must be caught breaking. */
const FAULT_RULES: Record<HubControl["fault"], SafetyRule> = {
  anyGrant: "admission-authority",
  rivalAfterExpiry: "one-exclusivity-holder",
  regrantOnRecover: "one-receipt-one-handoff",
  bareReadSettles: "no-bare-read-settlement",
};

function scenario(name: string): HubScenario {
  const found = vectors.scenarios.find((s) => s.name === name);
  if (found === undefined) throw new Error(`missing scenario ${name}`);
  return found;
}

function decisions(name: string): string[] {
  return scenario(name).steps.map((s) =>
    s.decision.kind === "refused"
      ? `refused:${s.decision.code}`
      : s.decision.kind,
  );
}

describe("hub-admission vectors", () => {
  test("hold every required scenario once", () => {
    const names = vectors.scenarios.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining([...REQUIRED_SCENARIOS]));
  });

  test("reject a settled state paired with the wrong evidence", () => {
    const tampered = structuredClone(raw) as {
      scenarios: { steps: { decision: Record<string, unknown> }[] }[];
    };
    const settled = tampered.scenarios
      .flatMap((s) => s.steps)
      .find((s) => s.decision.kind === "settled");
    if (settled === undefined) throw new Error("no settled step");
    settled.decision.state = "confirmed-absent";
    settled.decision.evidence = "applied-evidence";
    expect(() => parseHubAdmissionVectors(tampered)).toThrow(/state/);
  });

  test("reject an administrator decision carrying its own proof", () => {
    const tampered = structuredClone(raw) as {
      scenarios: { steps: { event: Record<string, unknown> }[] }[];
    };
    const admin = tampered.scenarios
      .flatMap((s) => s.steps)
      .find((s) => s.event.op === "admin.effect.resolve");
    if (admin === undefined) throw new Error("no admin step");
    admin.event.senderExclusion = true;
    expect(() => parseHubAdmissionVectors(tampered)).toThrow(/senderExclusion/);
  });

  test("reject an unknown field and a wrong catalog identifier", () => {
    const withExtra = structuredClone(raw) as {
      scenarios: { steps: { event: Record<string, unknown> }[] }[];
    };
    const event = withExtra.scenarios[0]?.steps[0]?.event;
    if (event === undefined) throw new Error("no first step");
    event.workId = "w-1";
    expect(() => parseHubAdmissionVectors(withExtra)).toThrow(/workId/);
    delete event.workId;
    event.catalogId = "OP-EFF-02";
    expect(() => parseHubAdmissionVectors(withExtra)).toThrow(/catalogId/);
  });

  for (const s of vectors.scenarios) {
    test(`${s.name} keeps every safety fact`, () => {
      expect(s.steps.length).toBeGreaterThan(0);
      expect(safetyViolations(s)).toEqual([]);
    });
  }

  for (const control of vectors.negativeControls) {
    test(`${control.name} is caught breaking ${FAULT_RULES[control.fault]}`, () => {
      const rules = safetyViolations(control).map((v) => v.rule);
      expect(rules).toContain(FAULT_RULES[control.fault]);
    });
  }

  test("catch the any-grant fault by comparing revisions", () => {
    const control = vectors.negativeControls.find(
      (c) => c.fault === "anyGrant",
    );
    if (control === undefined) throw new Error("no anyGrant control");
    const details = safetyViolations(control)
      .filter((v) => v.rule === "admission-authority")
      .map((v) => v.detail);
    expect(details).toEqual(["reservation 0 revision"]);
  });

  test("catch a settlement whose exclusion step is removed", () => {
    const tampered = structuredClone(scenario("escalate_operator_resolution"));
    tampered.steps = tampered.steps.filter(
      (s) => s.event.op !== "hub.verify-destination-exclusion",
    );
    const rules = safetyViolations(tampered).map((v) => v.rule);
    expect(rules).toContain("absent-settlement-backed");
  });

  test("catch an admission recorded with the model's audit flag forged", () => {
    const tampered = structuredClone(scenario("widened_grant_live_lease"));
    const last = tampered.steps.at(-1);
    if (last === undefined) throw new Error("no last step");
    last.decision = { kind: "admitted", invocation: 7 };
    const rules = safetyViolations(tampered).map((v) => v.rule);
    expect(rules).toContain("admission-authority");
  });

  test("cover every fault with a negative control", () => {
    const faults: string[] = vectors.negativeControls
      .map((c) => c.fault)
      .sort();
    expect(faults).toEqual(Object.keys(FAULT_RULES).sort());
  });

  test("refuse the stale revision and admit the fresh one", () => {
    const steps = decisions("stale_grant_race");
    expect(steps[4]).toBe("refused:grant-stale");
    expect(steps.at(-1)).toBe("admitted");
  });

  test("refuse a reservation under a lease the revocation dropped", () => {
    expect(decisions("revoked_lease_cannot_reserve")).toEqual([
      "claimed",
      "ack",
      "ack",
      "refused:lease-lost",
      "refused:invalid-request",
    ]);
  });

  test("refuse a consume under a reclaimed attempt number", () => {
    expect(decisions("reclaimed_attempt_number").at(-1)).toBe(
      "refused:lease-lost",
    );
  });

  test("refuse a consume after a higher revision is enabled", () => {
    expect(decisions("widened_grant_live_lease").at(-1)).toBe(
      "refused:grant-stale",
    );
  });

  test("refuse a second effect while the first is unsettled", () => {
    expect(decisions("two_effects_one_attempt").at(-1)).toBe(
      "refused:exclusivity-held",
    );
  });

  test("settle a runtime fence as absent only before the launch", () => {
    expect(decisions("runtime_fence_after_launch").at(-1)).toBe(
      "refused:reconciliation-proof-invalid",
    );
    const before = scenario("runtime_fence_before_launch").steps;
    expect(decisions("runtime_fence_before_launch")).toContain(
      "refused:no-continuation",
    );
    expect(before.at(-1)?.state.reservations[0]).toMatchObject({
      state: "confirmed-absent",
      launches: 0,
    });
  });

  test("admit one of two racing consumes", () => {
    expect(decisions("competing_attempts")).toEqual([
      "claimed",
      "refused:exclusivity-held",
      "reserved",
      "admitted",
      "refused:already-consumed",
    ]);
  });

  test("never answer twice after a lost reply and recovery", () => {
    const steps = decisions("lost_reply_crash_recover");
    expect(steps).toContain("refused:already-consumed");
    expect(steps).toContain("refused:no-reply-right");
    const last = scenario("lost_reply_crash_recover").steps.at(-1);
    expect(last?.state.reservations[0]?.receiptsIssued).toBe(1);
    expect(last?.state.reservations[0]?.state).toBe("confirmed-absent");
  });

  test("hand off and launch a duplicated receipt once", () => {
    const final = scenario("duplicate_receipt").steps.at(-1)?.state;
    expect(final?.reservations[0]?.handoffs).toBe(1);
    expect(final?.reservations[0]?.launches).toBe(1);
  });

  test("keep exclusivity through release until an administrator resolves", () => {
    const steps = scenario("escalate_operator_resolution").steps;
    const release = steps.find((s) => s.event.op === "lease.release");
    expect(release?.decision).toEqual({
      kind: "released",
      exclusivityStillHeld: true,
    });
    expect(
      decisions("escalate_operator_resolution").filter((d) =>
        d.startsWith("refused:reconciliation"),
      ),
    ).toHaveLength(2);
    const final = steps.at(-1)?.state.reservations[0];
    expect(final).toMatchObject({
      state: "operator-resolved",
      evidence: "sender-and-destination-exclusion",
      senderExcluded: true,
      destinationExcluded: true,
    });
    expect(decisions("escalate_operator_resolution").at(-1)).toBe("claimed");
  });

  test("refuse a late result bound to an older attempt", () => {
    const steps = scenario("late_result_older_attempt").steps;
    const late = steps.find(
      (s) =>
        s.event.op === "effect.reconcile" &&
        s.event.attempt === 1 &&
        s.event.reservation === 1,
    );
    expect(late?.decision).toEqual({
      kind: "refused",
      code: "reconciliation-proof-invalid",
      catalogCode: true,
    });
  });
});
