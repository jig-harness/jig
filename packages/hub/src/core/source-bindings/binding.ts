import type { ModeRecord, TrackerBinding } from "./mode-record.ts";
import type { SourceSubject } from "./subjects.ts";

/** How an unmanaged source was proven unmanaged (`OP-ID-11`). */
export type UnmanagedProof =
  | "explicit-record"
  | "namespace-never-enrolled"
  | "verified-absence";

interface BindingFacts {
  subject: SourceSubject;
  authorityGeneration: number;
  /** The record that says so. It names its predecessor by digest, so an equal
   * record has an equal history. */
  record?: ModeRecord;
  /** The registry commit the verification read. */
  head: string;
  verifiedAtMs: number;
}

export interface ManagedBinding extends BindingFacts {
  mode: "managed";
  pinnedInstanceId: string;
  trackerBinding?: TrackerBinding;
}

interface UnmanagedBinding extends BindingFacts {
  mode: "unmanaged";
  proof: UnmanagedProof;
}

/** What one verification of a subject's whole record history proved. */
export type VerifiedBinding = ManagedBinding | UnmanagedBinding;
