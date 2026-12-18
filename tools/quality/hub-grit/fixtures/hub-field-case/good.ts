// expect: 0
import { Type } from "typebox";
export const Closed = Type.Object(
  {
    workId: Type.String(),
    runUrl: Type.String(),
    headSha: Type.String(),
    ciStatus: Type.String(),
    "quotedName": Type.String(),
    x: Type.Integer(),
    attempt2: Type.Integer(),
    nested: Type.Object({ batchPart: Type.Integer() }),
  },
  { additionalProperties: false },
);
// Data used as map keys, literal values and configuration are left alone.
export const ByName = Type.Record(Type.String(), Type.String());
export const external = { work_id: 1, "run-url": "x" };
export const label = Type.Literal("work_id");
const key = "dynamic_name";
export const Computed = Type.Object({ [key]: Type.String() });
// Schema options are data: a keyword, or an example that carries an external name.
export const Keyword = Type.Object({ id: Type.String() }, { $id: "Keyword" });
export const Format = Type.String({ "x-format": "uri" });
export const Examples = Type.Object(
  { id: Type.String() },
  { examples: [{ work_id: "external" }], "x-source": { run_url: "u" } },
);
const okStamp = { sentAtMs: Type.Integer() };
export const Stamped = Type.Object({ ...okStamp });
declare const workId: unknown;
export const Shorthand = Type.Object({ workId });
