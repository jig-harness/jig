// expect: 4
export const A = { code: "rateLimited" };
export const B = { code: "rate_limited" };
export const C = { code: "Rate-Limited" };
export const D = { status: 429, code: "rate-limited-", message: "x" };
