// Scope: the hub core's failure values (ADR-0012): a handled failure is a value with a
// closed code, never a thrown error and never free text. The plugin's own
// `Outcome` cannot be imported here, since the package reads only its own
// directory and the protocol, and a code is all a hosted reply may carry.

/** A handled failure: a stable code and the closed evidence its caller may read. */
export type Failure<Code extends string, Evidence extends object = object> = {
  readonly code: Code;
} & Evidence;

export type Outcome<
  Value,
  Code extends string = string,
  Evidence extends object = object,
> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: Failure<Code, Evidence> };

export function ok<Value>(value: Value): { ok: true; value: Value } {
  return { ok: true, value };
}

export function failed<Code extends string>(
  code: Code,
): { ok: false; failure: { code: Code } };
export function failed<Code extends string, Evidence extends object>(
  code: Code,
  evidence: Evidence,
): { ok: false; failure: { code: Code } & Evidence };
export function failed(code: string, evidence?: object) {
  return { ok: false as const, failure: { ...evidence, code } };
}
