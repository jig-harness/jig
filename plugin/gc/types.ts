/** Lifecycle evidence is separate from age and from authority to remove. */
import type { Failure, Outcome as Result } from "../shared/outcome.ts";
import type { ScheduledUpgrade } from "../runtime/upgrade-record.ts";

export type KindName =
  | "worktrees"
  | "tool-state"
  | "scratch"
  | "receipts"
  | "orca-terminals"
  | "dispatch-state";
export type Outcome =
  | "collected"
  | "would-collect"
  | "refused"
  | "finding"
  | "unverified"
  | "failed";
export interface Resource {
  id: string;
  bytes?: number;
  details?: unknown;
}
export interface Proof {
  state: "dead" | "live" | "finding" | "unverified";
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
  /** The plugin upgrade the launcher ran before this scheduled run (`runtime/upgrade-record.ts`). */
  upgrade?: ScheduledUpgrade;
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
