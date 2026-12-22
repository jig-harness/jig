export interface Failure<Code extends string = string> {
  readonly code: Code;
  readonly reason: string;
  readonly cause?: unknown;
}

export type Outcome<Value, Problem extends Failure> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: Problem };

export function failed<Code extends string>(
  code: Code,
  reason: string,
  cause?: unknown,
): { ok: false; failure: Failure<Code> } {
  return {
    ok: false,
    failure: cause === undefined ? { code, reason } : { code, reason, cause },
  };
}
