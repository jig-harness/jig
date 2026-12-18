// expect: 9
// at: 6, 7, 8, 9, 10, 11, 13, 14, 15
declare function RequestEnvelope(kind: string, payload: unknown): unknown;
declare function ReplyEnvelope(kind: string, payload: unknown): unknown;
declare const Type: { Literal(value: string): unknown; Object(fields: object): unknown };
export const A = RequestEnvelope("prChanged", {});
export const B = RequestEnvelope("pr_changed", {});
export const C = ReplyEnvelope("PR.changed", {});
export const D = ReplyEnvelope("pr-changed", {});
export const E = RequestEnvelope("pr.", {});
export const F = RequestEnvelope("repo.-moved", {});
// A wire schema states its kind as the literal of a `kind` property.
export const G = Type.Object({ kind: Type.Literal("health_status") });
export const H = Type.Object({ "kind": Type.Literal("Error") });
export const I = Type.Object({ kind: Type.Literal("health.Status") });
