// Entry point for the typed examples the Lean hub-admission model emits into
// formal/vectors/hub-admission.json (formal/JigFormal/HubAdmission/). The
// types and constants live in `hub-admission-types.ts`, the closed-shape
// runtime guard in `hub-admission-parse.ts`, the recorded transition in
// `hub-admission-model.ts` and the independent safety checks in
// `hub-admission-check.ts`.
export * from "./hub-admission-types.ts";
export { parseHubAdmissionVectors } from "./hub-admission-parse.ts";
export {
  holders,
  safetyViolations,
  type SafetyRule,
  type Violation,
} from "./hub-admission-check.ts";
