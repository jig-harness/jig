// expect: 8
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
