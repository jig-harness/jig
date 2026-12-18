// expect: 0
import type { viewer } from "./types/viewer";
import type * as host from "../types/host";
import type routes from "./types/viewer/dashboard";
import { Part } from "./contract";
import { helper } from "./viewer-helper";
import { typed } from "./typesafe/viewer";
// A comment between the keyword and the modifier does not change the import.
import /* route declaration */ type { Viewer } from "./types/viewer";
import type {
  Multi,
} from "./types/viewer";
// A type-only default named `from` is still type-only.
import type from from "./types/viewer";
export { Part, helper, typed };
export type { viewer, host, routes, Viewer, Multi };
export type { viewer as again } from "./types/viewer";
export type * from "./types/viewer";
import type eq = require("./types/viewer");
export type Eq = typeof eq;
