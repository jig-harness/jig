/**
 * Registry of all eight canonical deterministic Jig scenarios (S1–S8).
 */
import type { ScenarioId, ScenarioSpec, ScenarioStep } from "./model.ts";
import { SCENARIO_S1, SCENARIO_S2 } from "./scenarios-s1-s2.ts";
import { SCENARIO_S3, SCENARIO_S4 } from "./scenarios-s3-s4.ts";
import { SCENARIO_S5, SCENARIO_S6 } from "./scenarios-s5-s6.ts";
import { SCENARIO_S7, SCENARIO_S8 } from "./scenarios-s7-s8.ts";

export const SCENARIOS: readonly ScenarioSpec[] = [
  SCENARIO_S1,
  SCENARIO_S2,
  SCENARIO_S3,
  SCENARIO_S4,
  SCENARIO_S5,
  SCENARIO_S6,
  SCENARIO_S7,
  SCENARIO_S8,
] as const;

const BY_ID: Readonly<Record<ScenarioId, ScenarioSpec>> = {
  S1: SCENARIO_S1,
  S2: SCENARIO_S2,
  S3: SCENARIO_S3,
  S4: SCENARIO_S4,
  S5: SCENARIO_S5,
  S6: SCENARIO_S6,
  S7: SCENARIO_S7,
  S8: SCENARIO_S8,
};

export function getScenario(id: ScenarioId): ScenarioSpec {
  return BY_ID[id];
}

export function resolveScenarioStep(
  scenario: ScenarioSpec,
  stepNumber?: number,
): ScenarioStep {
  if (stepNumber !== undefined) {
    const found = scenario.steps.find((s) => s.step === stepNumber);
    if (found) return found;
  }
  return (
    scenario.steps[scenario.restStepIndex] ??
    scenario.steps[0] ??
    (SCENARIO_S1.steps[0] as ScenarioStep)
  );
}
