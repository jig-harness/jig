// expect: 13
// at: 5, 6, 8, 10, 11, 13, 15, 15, 19, 22, 23, 27, 30
import { Type } from "typebox";
export const Snake = Type.Object({
  work_id: Type.String(),
  run_url: Type.String(),
});
export const Kebab = Type.Object({ "head-sha": Type.String() });
export const Acronym = Type.Object({
  runURL: Type.String(),
  ciSHA: Type.String(),
});
export const Pascal = Type.Object({ Status: Type.String() });
// A shared field set declared beside the schema is read through its builders.
const stamp = { sentAt_ms: Type.Integer(), "trace_id": Type.String() };
export const Spread = Type.Object({ ...stamp });
// A shorthand member names a property as much as a written one does.
declare const work_id: unknown;
export const Shorthand = Type.Object({ work_id });
// A prefix is a schema keyword only in the options, never as a field name.
export const Prefixed = Type.Object({
  "$bad": Type.String(),
  "x-bad": Type.String(),
});
// A nested schema is read on its own, and so is a field beside a nested option.
export const Nested = Type.Object(
  { outer: Type.Object({ inner_name: Type.String() }) },
  { examples: [{ outerName: "x" }] },
);
export const Sibling = Type.Object({ first_name: Type.String() }, { $id: "S" });
