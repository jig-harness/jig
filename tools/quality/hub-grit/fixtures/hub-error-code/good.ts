// expect: 0
declare const Type: { Literal(value: string): unknown; Union(values: unknown[]): unknown };
export const A = { code: "rate-limited" };
export const B = { code: "stale-revision", status: 409 };
export const C = { code: "invalid" };
export const G = { "code": "rate-limited" };
export const H = { code: Type.Literal("rate-limited") };
export const ErrorCode = Type.Union([
  Type.Literal("rate-limited"),
  Type.Literal("stale-revision"),
]);
// A code that is not a string literal, or a property of another name, is not an error code.
declare const code: string;
export const D = { code };
export const E = { code: 404 };
export const F = { errorKind: "rate_limited" };
// A literal outside an error-code declaration is a value of its own.
export const Mode = Type.Union([Type.Literal("dry_run")]);
