// expect: 8
declare const Type: { Literal(value: string): unknown; Union(values: unknown[]): unknown };
export const A = { code: "rateLimited" };
export const B = { code: "rate_limited" };
export const C = { code: "Rate-Limited" };
export const D = { status: 429, code: "rate-limited-", message: "x" };
export const E = { "code": "RATE_LIMITED" };
export const F = { code: Type.Literal("rate_limited") };
export const ErrorCode = Type.Union([
  Type.Literal("rate-limited"),
  Type.Literal("staleRevision"),
  Type.Literal("not found"),
]);
