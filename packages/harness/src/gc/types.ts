/** Lifecycle evidence is separate from age and from authority to remove. */
import type {
  Failure,
  Outcome as Result,
} from "../../../../plugin/shared/outcome.ts";

import type { KindName } from "../shared/gc-declaration.ts";

export type { KindName };
export type Outcome =
  | "collected"
  | "would-collect"
  | "refused"
  | "finding"
  | "unverified"
  | "gone"
  | "failed";
export interface Resource {
  id: string;
  bytes?: number;
  details?: unknown;
}
export interface Proof {
  /** `gone`: the resource was deleted since the inventory, so nothing is left to collect. */
  state: "dead" | "live" | "finding" | "unverified" | "gone";
  reason: string;
  /** Missing creator coordination is an explicit collection veto. */
  reportOnly?: string;
  /** Evidence merged into the receipt line's `details`, whatever the state. */
  details?: unknown;
  /** The proof reports a failure of the run itself: the run ends nonzero. */
  failing?: true;
}
export interface CollectionKind {
  name: KindName;
  repository?: string;
  declaration: string;
  /** The resources to prove, or why they cannot be listed (an `unverified` inventory line). */
  inventory(): Promise<Result<Resource[]>>;
  prove(resource: Resource): Promise<Proof>;
  collect(resource: Resource): Promise<{
    outcome: "collected" | "refused" | "failed";
    reason: string;
    details?: unknown;
  }>;
  describe(resource: Resource): string;
  exclusive<T>(body: () => Promise<T>): Promise<T>;
  /**
   * In a collecting run, maintenance of a resource the run keeps: called
   * under `exclusive` for a proof that is not collected, it rechecks its own
   * evidence and returns what it did for the receipt line, or null when it
   * did nothing.
   */
  tidy?(resource: Resource, proof: Proof): Promise<Tidied | null>;
  /** What the kind measured across the run, recorded on its receipt entry. */
  summary?(): unknown;
}
/** What a kind's maintenance of a kept resource did. */
export interface Tidied {
  /** Merged into the receipt line's `details`. */
  details: unknown;
  /** The maintenance itself failed: the run ends nonzero with this reason. */
  failure?: string;
}
export interface ReceiptLine {
  kind: KindName;
  repository?: string;
  resource: string;
  description: string;
  outcome: Outcome;
  reason: string;
  proof?: string;
  details?: unknown;
  bytes?: number;
}
export interface Receipt {
  version: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  collect: boolean;
  completed: boolean;
  kinds: KindRecord[];
  resources: ReceiptLine[];
  exitStatus: number;
  /** A run-level failure, such as refused configuration or unresolved fixture registry pressure. */
  failure?: RunFailure;
}
/**
 * A kind a run evaluated. Its `status` is `run` unless the run's own
 * verification failed the kind (the fixture registry's capacity fails
 * `scratch`), then `failed` with the `reason`; the other kinds stay `run`.
 * A receipt older than the field has none.
 */
export interface KindRecord {
  name: KindName;
  repository?: string;
  declaration: string;
  status?: "run" | "failed";
  reason?: string;
  /** What the kind measured across the run (`summary`), such as the space kept worktrees hold. */
  space?: unknown;
}
/** A run's failure as its receipt records it: a stable code and its reason. */
export interface RunFailure {
  code: string;
  reason: string;
  /** The kind the failure belongs to, when it fails one kind and not the whole run. */
  kind?: KindName;
}
/** A kind's failure found after the run evaluated every kind. */
export interface KindFailure {
  kind: KindName;
  failure: Failure;
}
