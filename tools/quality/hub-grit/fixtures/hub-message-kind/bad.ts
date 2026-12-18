// expect: 6
// at: 5, 6, 7, 8, 9, 10
declare function RequestEnvelope(kind: string, payload: unknown): unknown;
declare function ReplyEnvelope(kind: string, payload: unknown): unknown;
export const A = RequestEnvelope("prChanged", {});
export const B = RequestEnvelope("pr_changed", {});
export const C = ReplyEnvelope("PR.changed", {});
export const D = ReplyEnvelope("pr-changed", {});
export const E = RequestEnvelope("pr.", {});
export const F = RequestEnvelope("repo.-moved", {});
