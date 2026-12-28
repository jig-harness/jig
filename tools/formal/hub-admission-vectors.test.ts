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
  "reserve_under_widened_grant",
  "reclaimed_attempt_number",
  "widened_grant_live_lease",
  "incarnation_fence",
  "quarantine",
  "premature_restore_open",
  "competing_attempts",
  "two_effects_one_attempt",
  "reserve_after_consume",
  "rival_after_lease_expiry",
  "uncertain_bare_read",
  "runtime_fence_after_launch",
  "runtime_fence_before_launch",
  "launch_started_evidence",
  "post_launch_absent_refused",
  "launch_started_report_lost",
  "escalate_operator_resolution",
  "late_result_older_attempt",
  "external_write_applied",
  "external_write_destination_fence",
  "third_host_launch",
] as const;

const INTERLEAVINGS = ["expire", "revoke", "hub_crash", "host_crash"].flatMap(
  (what) =>
    ["reserve", "consume", "reply", "handoff"].map(
      (after) => `interleave_${what}_after_${after}`,
    ),
);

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

  test("hold every interleaving of an environment event into the launch", () => {
    const names = vectors.scenarios.map((s) => s.name);
    expect(INTERLEAVINGS).toHaveLength(16);
    expect(names).toEqual(expect.arrayContaining(INTERLEAVINGS));
    expect(decisions("interleave_hub_crash_after_consume")[5]).toBe(
      "refused:no-reply-right",
    );
    expect(decisions("interleave_expire_after_reserve")[3]).toBe(
      "refused:lease-lost",
    );
    expect(decisions("interleave_host_crash_after_handoff")[6]).toBe(
      "refused:no-continuation",
    );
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

  test("reject duplicate hosts, duplicate reservations and unsafe integers", () => {
    const duplicateHost = structuredClone(raw) as {
      scenarios: { initial: { hosts: Record<string, unknown>[] } }[];
    };
    const hosts = duplicateHost.scenarios[0]?.initial.hosts;
    if (hosts === undefined || hosts.length === 0) throw new Error("no hosts");
    hosts.push({ ...hosts[0] });
    expect(() => parseHubAdmissionVectors(duplicateHost)).toThrow(/hosts/);

    const duplicateReservation = structuredClone(raw) as {
      scenarios: {
        steps: { state: { reservations: Record<string, unknown>[] } }[];
      }[];
    };
    const reserved = duplicateReservation.scenarios[0]?.steps.find(
      (s) => s.state.reservations.length > 0,
    );
    if (reserved === undefined) throw new Error("no reservation");
    reserved.state.reservations.push({ ...reserved.state.reservations[0] });
    expect(() => parseHubAdmissionVectors(duplicateReservation)).toThrow(
      /reservations/,
    );

    const unsafe = structuredClone(raw) as {
      scenarios: { steps: { event: Record<string, unknown> }[] }[];
    };
    const event = unsafe.scenarios[0]?.steps[0]?.event;
    if (event === undefined) throw new Error("no first step");
    event.attempt = 9007199254740992;
    expect(() => parseHubAdmissionVectors(unsafe)).toThrow(/attempt/);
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

  for (const outcome of ["confirmed-applied", "definite-refusal"] as const) {
    test(`catch a ${outcome} settlement without a counted handoff`, () => {
      const tampered = structuredClone(scenario("external_write_applied"));
      tampered.steps = tampered.steps.filter(
        (s) => s.event.op !== "host.record-handoff",
      );
      const settle = tampered.steps.find(
        (s) => s.event.op === "effect.reconcile",
      );
      if (settle === undefined || settle.decision.kind !== "settled")
        throw new Error("no settled step");
      settle.event.evidence = outcome;
      settle.decision.state = outcome;
      settle.decision.evidence = outcome;
      const row = settle.state.reservations[0];
      if (row === undefined) throw new Error("no reservation");
      row.state = outcome;
      row.evidence = outcome;
      expect(safetyViolations(tampered)).toContainEqual({
        rule: "settlement-requires-handoff",
        step: tampered.steps.indexOf(settle),
        detail: "reservation 0",
      });
    });
  }

  test("catch an admission recorded with the model's audit flag forged", () => {
    const tampered = structuredClone(scenario("widened_grant_live_lease"));
    const last = tampered.steps.at(-1);
    if (last === undefined) throw new Error("no last step");
    last.decision = { kind: "admitted", invocation: 7 };
    const row = last.state.reservations.find((r) => r.id === 0);
    if (row === undefined) throw new Error("no reservation 0");
    row.state = "possibly-started";
    row.invocation = 7;
    row.auditOk = true;
    row.replyRight = true;
    const details = safetyViolations(tampered)
      .filter((v) => v.rule === "admission-authority")
      .map((v) => v.detail);
    expect(details).toEqual(["reservation 0 revision"]);
  });

  test("catch a state that drops an unsettled effect", () => {
    const tampered = structuredClone(scenario("rival_after_lease_expiry"));
    const expire = tampered.steps.find((s) => s.event.op === "lease.expire");
    if (expire === undefined) throw new Error("no expire step");
    expire.state.reservations = [];
    const rules = safetyViolations(tampered).map((v) => v.rule);
    expect(rules).toContain("open-reservation-retained");
  });

  test("catch a reply recorded after its right to answer was lost", () => {
    const tampered = structuredClone(scenario("lost_reply_crash_recover"));
    const reply = tampered.steps.find(
      (s, i) => i > 6 && s.event.op === "effect.admitted",
    );
    if (reply === undefined) throw new Error("no reply after recovery");
    reply.decision = { kind: "receipt-issued" };
    const rules = safetyViolations(tampered).map((v) => v.rule);
    expect(rules).toContain("action-prerequisites");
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

  test("refuse a reservation under a widened grant while the lease is old", () => {
    expect(decisions("reserve_under_widened_grant")).toEqual([
      "claimed",
      "ack",
      "refused:grant-stale",
      "refused:invalid-request",
    ]);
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

  test("refuse a stale release and renewal under a reclaimed attempt number", () => {
    expect(decisions("reclaimed_attempt_number")).toEqual([
      "claimed",
      "reserved",
      "released",
      "claimed",
      "refused:lease-lost",
      "refused:not-found",
      "refused:lease-lost",
    ]);
  });

  test("refuse a consume after a higher revision is enabled", () => {
    expect(decisions("widened_grant_live_lease").at(-1)).toBe(
      "refused:grant-stale",
    );
  });

  test("refuse a second effect while the first is unsettled", () => {
    expect(decisions("two_effects_one_attempt")).toEqual([
      "claimed",
      "reserved",
      "refused:exclusivity-held",
      "admitted",
      "refused:invalid-request",
    ]);
    expect(decisions("reserve_after_consume").at(-1)).toBe(
      "refused:exclusivity-held",
    );
  });

  test("refuse consume, renewal and release from a fenced incarnation", () => {
    expect(decisions("incarnation_fence")).toEqual([
      "claimed",
      "reserved",
      "ack",
      "refused:incarnation-fenced",
      "refused:incarnation-fenced",
      "refused:incarnation-fenced",
    ]);
  });

  test("refuse opening the restore fence until every effect is disposed", () => {
    expect(decisions("quarantine")).toEqual([
      "claimed",
      "reserved",
      "ack",
      "refused:quarantine-active",
      "refused:recovery-paused",
      "abandoned",
      "released",
      "ack",
      "claimed",
      "reserved",
      "admitted",
    ]);
    expect(decisions("premature_restore_open")).toEqual([
      "claimed",
      "reserved",
      "ack",
      "refused:recovery-paused",
      "abandoned",
      "released",
      "ack",
    ]);
  });

  test("settle a runtime fence as absent only before the launch", () => {
    expect(decisions("runtime_fence_after_launch").at(-1)).toBe(
      "refused:reconciliation-proof-invalid",
    );
    expect(decisions("runtime_fence_before_launch").slice(6)).toEqual([
      "refused:no-continuation",
      "settled",
    ]);
    const before = scenario("runtime_fence_before_launch").steps;
    expect(before.at(-1)?.state.reservations[0]).toMatchObject({
      state: "confirmed-absent",
      launches: 0,
    });
    const after = scenario("runtime_fence_after_launch").steps;
    expect(after[5]?.state.reservations[0]).toMatchObject({
      state: "possibly-started",
      launches: 1,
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

  test("launch only a launch effect and settle it only on its exit", () => {
    expect(decisions("successful_launch")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "launched",
      "launch-started",
      "settled",
      "released",
      "claimed",
    ]);
    const launch = scenario("successful_launch").steps[5];
    expect(launch?.state.reservations[0]).toMatchObject({
      state: "possibly-started",
      launches: 1,
    });
    expect(decisions("third_host_launch").slice(0, 8)).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "launched",
      "launch-started",
      "settled",
    ]);
    const hosts = scenario("third_host_launch").steps[0]?.state.hosts.map(
      (h) => h.host,
    );
    expect(hosts).toContain(3);
  });

  test("keep a launch uncertain until the hub accepts start evidence", () => {
    expect(decisions("launch_started_evidence")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "refused:reconciliation-proof-invalid",
      "launched",
      "refused:reconciliation-proof-invalid",
      "launch-started",
      "settled",
      "released",
    ]);
    const steps = scenario("launch_started_evidence").steps;
    expect(steps[6]?.state.reservations[0]).toMatchObject({
      state: "possibly-started",
      launches: 1,
    });
    expect(steps[8]?.state.reservations[0]).toMatchObject({
      state: "running",
      launches: 1,
    });
  });

  test("refuse authoritative absence after a recorded launch", () => {
    expect(decisions("post_launch_absent_refused")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "launched",
      "ack",
      "ack",
      "refused:reconciliation-proof-invalid",
      "escalated",
      "refused:reconciliation-proof-invalid",
    ]);
  });

  test("keep a crash after the launch uncertain without start evidence", () => {
    expect(decisions("launch_started_report_lost")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "launched",
      "ack",
      "refused:reconciliation-proof-invalid",
      "escalated",
    ]);
    expect(
      scenario("launch_started_report_lost").steps.at(-1)?.state
        .reservations[0],
    ).toMatchObject({
      state: "escalated",
      launches: 1,
    });
  });

  test("catch authoritative absence accepted after a launch", () => {
    const tampered = structuredClone(scenario("post_launch_absent_refused"));
    const confirm = tampered.steps[8];
    if (confirm === undefined) throw new Error("no confirm step");
    confirm.decision = { kind: "ack" };
    const row = confirm.state.reservations[0];
    if (row === undefined) throw new Error("no reservation 0");
    row.authoritativeAbsent = true;
    const rules = safetyViolations(tampered).map((v) => v.rule);
    expect(rules).toContain("authoritative-absence-consistent");
  });

  test("catch a launch exit accepted before start evidence", () => {
    const tampered = structuredClone(scenario("launch_started_evidence"));
    const started = tampered.steps[8];
    if (started === undefined) throw new Error("no launch-started step");
    started.decision = {
      kind: "refused",
      code: "reconciliation-proof-invalid",
      catalogCode: true,
    };
    const rules = safetyViolations(tampered).map((v) => v.rule);
    expect(rules).toContain("launch-start-evidence");
  });

  test("settle an external write on its own evidence, never a runtime fence", () => {
    expect(decisions("external_write_applied")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "settled",
      "released",
      "claimed",
    ]);
    expect(decisions("external_write_destination_fence")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "refused:invalid-request",
      "refused:reconciliation-proof-invalid",
      "ack",
      "refused:reconciliation-proof-invalid",
      "ack",
      "settled",
      "released",
    ]);
    expect(
      scenario("external_write_destination_fence").steps[10]?.state
        .reservations[0],
    ).toMatchObject({
      state: "confirmed-absent",
      evidence: "destination-fenced-guarantee",
      authoritativeAbsent: true,
      destinationExcluded: true,
    });
  });

  test("never answer twice after a lost reply and recovery", () => {
    const steps = decisions("lost_reply_crash_recover");
    expect(steps[7]).toBe("refused:already-consumed");
    expect(steps[8]).toBe("refused:no-reply-right");
    expect(steps[10]).toBe("refused:receipt-unusable");
    const last = scenario("lost_reply_crash_recover").steps.at(-1);
    expect(last?.state.reservations[0]?.receiptsIssued).toBe(1);
    expect(last?.state.reservations[0]?.state).toBe("confirmed-absent");
  });

  test("hand off and launch a duplicated receipt once", () => {
    expect(decisions("duplicate_receipt")).toEqual([
      "claimed",
      "reserved",
      "admitted",
      "receipt-issued",
      "handoff-started",
      "refused:receipt-unusable",
      "launched",
      "refused:no-continuation",
    ]);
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
    const outcomes = decisions("escalate_operator_resolution");
    expect(outcomes[10]).toBe("refused:reconciliation-proof-invalid");
    expect(outcomes[12]).toBe("refused:reconciliation-proof-invalid");
    expect(outcomes[14]).toBe("refused:reconciliation-proof-invalid");
    expect(outcomes[16]).toBe("settled");
    const final = steps.at(-1)?.state.reservations[0];
    expect(final).toMatchObject({
      state: "operator-resolved",
      evidence: "sender-and-destination-exclusion",
      senderExcluded: true,
      destinationExcluded: true,
      authoritativeAbsent: true,
    });
    expect(outcomes.at(-1)).toBe("claimed");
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
    expect(steps.at(-1)?.decision.kind).toBe("settled");
  });
});
