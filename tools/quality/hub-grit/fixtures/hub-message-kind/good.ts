// expect: 0
declare function RequestEnvelope(kind: string, payload: unknown): unknown;
declare function ReplyEnvelope(kind: string, payload: unknown): unknown;
declare function otherBuilder(kind: string): unknown;
declare const Type: { Literal(value: string): unknown; Object(fields: object): unknown };
declare const kind: string;
export const A = RequestEnvelope("pr.changed", {});
export const B = ReplyEnvelope("intake.inventory.submit", {});
export const C = ReplyEnvelope("error", {});
export const H = RequestEnvelope("repo.default-branch-moved", {});
export const I = ReplyEnvelope("host.held-state", {});
export const D = RequestEnvelope(kind, {});
// Only the envelope builders and a `kind` property take a message kind.
export const E = otherBuilder("pr_changed");
export const F = Type.Object({ kind: Type.Literal("health.status"), payload: Type.Object({}) });
export const G = Type.Object({ mode: Type.Literal("dry_run") });
// A `kind` discriminant of a schema that is not a message has no `payload`.
export const J = Type.Object({ kind: Type.Literal("PullRequest") });
// A `payload` nested in a field does not make the outer object a message.
export const K = Type.Object({ kind: Type.Literal("PullRequest"), meta: Type.Object({ payload: Type.String() }) });
