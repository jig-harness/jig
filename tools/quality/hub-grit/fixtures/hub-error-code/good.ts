// expect: 0
export const A = { code: "rate-limited" };
export const B = { code: "stale-revision", status: 409 };
export const C = { code: "invalid" };
// A code that is not a string literal, or a property of another name, is not an error code.
declare const code: string;
export const D = { code };
export const E = { code: 404 };
export const F = { errorKind: "rate_limited" };
