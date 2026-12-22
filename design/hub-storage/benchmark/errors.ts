// The benchmark's typed failures. A caller branches on the class or its
// stable code, never on a message. A bug or a broken invariant is a `Defect`
// (plugin/shared/outcome.ts).
export type FailureCode =
  | "usage"
  | "refused"
  | "actor-ended"
  | "actor-failed"
  | "postgres-unavailable"
  | "reply-invalid"
  | "rebuild-unseeded"
  | "rebuild-mismatch";

/** A benchmark failure that stops the run before any timing is printed. */
export class BenchmarkError extends Error {
  override name = "BenchmarkError";
  readonly code: FailureCode;
  constructor(code: FailureCode, message: string) {
    super(message);
    this.code = code;
  }
}
