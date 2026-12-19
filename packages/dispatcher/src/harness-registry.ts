// Scope: host-side harness adapter interface and registry (ADR-0026). Every
// host execution adapter registers behind one interface; code outside the
// adapter selects and inspects routes through this registry.
import {
  type AdmissionDecision,
  ANTIGRAVITY_MIN_CLI_VERSION,
  type AntigravityRoutePolicy,
  type BillingRouteKind,
  diagnoseAntigravityAdmission,
  evaluateAntigravityAdmission,
  type HostContext,
  type InterpretedExecution,
  interpretAntigravityExecution,
  type OperatorDiagnostics,
  type RawExecutionResult,
  type WorkloadAdmissionRequest,
  type WorkloadStage,
} from "./antigravity-adapter.ts";

export interface HostHarnessAdapter {
  readonly id: string;
  readonly program: string;
  readonly supportedBillingRoutes: readonly BillingRouteKind[];
  readonly eligiblePlatforms: readonly string[];
  readonly minimumCliVersion: string;
  readonly allowedStages: readonly WorkloadStage[];
  evaluatePreClaim(
    request: WorkloadAdmissionRequest,
    policy: AntigravityRoutePolicy,
    host: HostContext,
  ): AdmissionDecision;
  interpretExecution(execution: RawExecutionResult): InterpretedExecution;
  diagnose(
    decision: AdmissionDecision,
    policy: AntigravityRoutePolicy,
    host: HostContext,
  ): OperatorDiagnostics;
}

const antigravityHostAdapter: HostHarnessAdapter = {
  id: "antigravity",
  program: "agy",
  supportedBillingRoutes: ["personal-seat"],
  eligiblePlatforms: ["linux"],
  minimumCliVersion: ANTIGRAVITY_MIN_CLI_VERSION,
  allowedStages: ["review.respond", "analysis.readonly"],
  evaluatePreClaim: evaluateAntigravityAdmission,
  interpretExecution: interpretAntigravityExecution,
  diagnose: diagnoseAntigravityAdmission,
};

export interface HostHarnessRegistry {
  register(
    adapter: HostHarnessAdapter,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  get(id: string): HostHarnessAdapter | undefined;
  list(): readonly HostHarnessAdapter[];
}

export function createDefaultHostHarnessRegistry(): HostHarnessRegistry {
  const byId = new Map<string, HostHarnessAdapter>([
    [antigravityHostAdapter.id, antigravityHostAdapter],
  ]);
  return {
    register(adapter) {
      if (byId.has(adapter.id))
        return {
          ok: false,
          reason: `host harness adapter "${adapter.id}" is already registered`,
        };
      byId.set(adapter.id, adapter);
      return { ok: true };
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
  };
}
