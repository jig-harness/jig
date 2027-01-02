// Scope: shared types for the hosted-hub release protocol compatibility check.

/** Typed failure for contract extraction, recording, or snapshot errors. */
export class HubCompatError extends Error {
  override name = "HubCompatError";
}

export type JsonSchema = Readonly<Record<string, unknown>> | boolean;

export type Direction = "machine-to-hub" | "hub-to-machine";

export type SnapshotKind = "baseline" | "release";

export interface EndpointSnapshot {
  readonly method: string;
  readonly path: string;
  readonly listener: string;
  readonly direction: string;
  readonly mcpTool?: string;
}

export interface MessageSnapshot {
  readonly kind: string;
  readonly schema: JsonSchema;
}

export interface RouteSnapshot {
  readonly name: string;
  readonly version: number;
  readonly audiences: readonly string[];
  readonly endpoints: readonly EndpointSnapshot[];
  readonly bodiless?: true;
  readonly request?: MessageSnapshot;
  readonly replies: readonly MessageSnapshot[];
  readonly deliveries: readonly MessageSnapshot[];
}

export interface ContractGates {
  /** Capabilities a machine can announce at sign-in. */
  readonly capabilities: readonly string[];
  /** Opt-in request headers declared in the protocol (lowercase). */
  readonly headers: readonly string[];
  /** Message versions served per route name. */
  readonly versions: Readonly<Record<string, readonly number[]>>;
}

export interface ContractSnapshot {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly kind: SnapshotKind;
  readonly commit: string;
  /** UTC calendar date in YYYY-MM-DD form. */
  readonly releasedAt: string;
  readonly gates: ContractGates;
  readonly definitions: Readonly<Record<string, JsonSchema>>;
  readonly routes: Readonly<Record<string, RouteSnapshot>>;
}

export type AdditionGate =
  | { readonly kind: "capability"; readonly name: string }
  | { readonly kind: "version"; readonly version: number }
  | {
      readonly kind: "header";
      readonly name: string;
      readonly value?: string;
    };

export type PrimitiveValue = string | number | boolean | null;

export interface VariantDiscriminator {
  readonly field: string;
  readonly value: PrimitiveValue;
}

export type DeclaredAddition =
  | {
      readonly route: string;
      readonly version: number;
      readonly message: string;
      readonly path: string;
      readonly change: "field";
      readonly gate: AdditionGate;
      readonly reason: string;
    }
  | {
      readonly route: string;
      readonly version: number;
      readonly message: string;
      readonly path: string;
      readonly change: "value";
      readonly value: PrimitiveValue;
      readonly gate: AdditionGate;
      readonly reason: string;
    }
  | {
      readonly route: string;
      readonly version: number;
      readonly message: string;
      readonly path: string;
      readonly change: "variant";
      readonly discriminator: VariantDiscriminator;
      readonly gate: AdditionGate;
      readonly reason: string;
    };

export interface CompatFinding {
  readonly releaseId: string;
  readonly releaseKind: SnapshotKind;
  readonly releasedAt: string;
  readonly route: string;
  readonly message: string;
  readonly direction: Direction;
  readonly path: string;
  readonly problem: string;
  readonly remedy: string;
}

export interface CompatibilityReport {
  readonly comparedReleases: readonly string[];
  readonly skippedReleases: readonly string[];
  readonly declarationErrors: readonly string[];
  readonly snapshotErrors: readonly string[];
  readonly findings: readonly CompatFinding[];
  readonly failures: readonly string[];
  readonly notes: readonly string[];
}
