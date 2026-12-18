// expect: 0
declare function RequestEnvelope(kind: string, payload: unknown): unknown;
declare function ReplyEnvelope(kind: string, payload: unknown): unknown;
declare function otherBuilder(kind: string): unknown;
declare const kind: string;
export const A = RequestEnvelope("pr.changed", {});
export const B = ReplyEnvelope("intake.inventory.submit", {});
export const C = ReplyEnvelope("error", {});
export const H = RequestEnvelope("repo.default-branch-moved", {});
export const I = ReplyEnvelope("host.held-state", {});
export const D = RequestEnvelope(kind, {});
// Only the envelope builders take a message kind.
export const E = otherBuilder("pr_changed");
