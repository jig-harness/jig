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
  "incarnation_fence",
  "quarantine",
  "competing_attempts",
  "rival_after_lease_expiry",
  "uncertain_bare_read",
  "escalate_operator_resolution",
  "late_result_older_attempt",
] as const;

/** The safety rule each deliberate fault must be caught breaking. */
const FAULT_RULES: Record<HubControl["fault"], SafetyRule> = {
  anyGrant: "admission-audited",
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
