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
// Schema keywords are not field names.
export const Keyword = Type.Object({ id: Type.String() }, { $id: "Keyword" });
export const Format = Type.String({ "x-format": "uri" });
const okStamp = { sentAtMs: Type.Integer() };
export const Stamped = Type.Object({ ...okStamp });
