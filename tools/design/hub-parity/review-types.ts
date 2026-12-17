/** The format of a review case and of the outcome a replay reports. */

export interface Binding {
  workId: string;
  repo: string;
  attempt: number;
  authorityGeneration: number;
  grantRevision: number;
  prNumber: number;
  headSha: string;
  baseSha: string;
  policyRevision: number;
  evidenceRevision: number;
  inventoryDigest: string;
}

/** How a reply travels: whole when absent. */
type Delivery = "lost" | "truncated";

export interface Read {
  do: "read";
  at: number;
  offset?: number;
  digest?: string;
  total?: number;
  grantRevision?: number;
  projection?: "threads";
  reply?: Delivery;
}
export interface Handoff {
  do: "handoff";
  at: number;
  order: string;
  offset: number;
}
/** What a proposal says it answers, where that is not what it was handed. */
export interface Echo {
  order?: string;
  workId?: string;
  attempt?: number;
  offset?: number;
  total?: number;
  inventoryDigest?: string;
}
export interface Propose {
  do: "propose";
  at: number;
  order: string;
  findings?: string[];
  evidenceRevision?: number;
  disposition?: "fixed" | "deferred" | "needs-human";
  replies?: string[];
  echo?: Echo;
  reply?: Delivery;
}
export interface Change
  extends Partial<Omit<Binding, "workId" | "repo" | "attempt" | "prNumber">> {
  do: "change";
  at: number;
  findings?: string[];
  pages?: number[];
  inScope?: boolean;
  /** The reviewer's own revision: it keys the required review, not the inventory. */
  reviewerProfileRevision?: number;
  expired?: boolean;
}
export interface Result {
  do: "result";
  at: number;
  coverage: "complete" | "partial";
  /** What the review was for; the required purpose when absent. */
  purpose?: string;
  headSha?: string;
  baseSha?: string;
  policyRevision?: number;
  reviewerProfileRevision?: number;
}
export interface Write {
  do: "write";
  at: number;
  kind: "push" | "reply" | "resolve" | "merge";
  target?: string;
}
export type Step =
  | Read
  | Handoff
  | Propose
  | { do: "settle"; at: number; order: string }
  | { do: "refuse"; at: number; order: string; code: string }
  | { do: "timeout"; at: number; order: string }
  | Change
  | { do: "restart"; at: number; attempt: number }
  | Result
  | Write;

export interface Assignment {
  order: string;
  attempt: number;
  offset: number;
  count: number;
}

export interface Expectation {
  findings: string[];
  assignments: Assignment[];
  refusals: { at: number; code: string }[];
  covered: boolean;
  reviewSatisfied: boolean;
  admittedWrites: number[];
}

export interface ReviewCase {
  id: string;
  title: string;
  clock: string;
  binding: Binding;
  inventory: { findings: string[]; pages: number[] };
  steps: Step[];
  expect: Expectation;
}

export interface Run extends Expectation {
  /** The digest of the inventory the last walk read, or null when it read none. */
  walked: string | null;
  /** Frames the replay built that the protocol does not accept. */
  defects: string[];
  /** Why each frame refused as `invalid-request` broke the protocol. */
  rejected: string[];
}
