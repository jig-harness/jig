// expect: 9
// at: 6, 7, 8, 9, 10, 11, 14, 15, 16
declare function RequestEnvelope(kind: string, payload: unknown): unknown;
declare function ReplyEnvelope(kind: string, payload: unknown): unknown;
declare const Type: { Literal(value: string): unknown; Object(fields: object): unknown };
export const A = RequestEnvelope("prChanged", {});
export const B = RequestEnvelope("pr_changed", {});
export const C = ReplyEnvelope("PR.changed", {});
export const D = ReplyEnvelope("pr-changed", {});
export const E = RequestEnvelope("pr.", {});
export const F = RequestEnvelope("repo.-moved", {});
// A wire message schema states its kind as the literal of a `kind` property
// beside a `payload`, in either order.
export const G = Type.Object({ kind: Type.Literal("health_status"), payload: Type.Object({}) });
export const H = Type.Object({ payload: Type.Object({}), "kind": Type.Literal("Error") });
export const I = Type.Object({ id: Type.String(), kind: Type.Literal("health.Status"), payload: Type.Object({}) });
