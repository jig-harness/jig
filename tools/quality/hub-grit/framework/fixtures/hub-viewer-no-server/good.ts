// expect: 0
import { treaty } from "@elysia/eden";
import { Part } from "@jig/protocol";
import type { Poll } from "./contract";
import { render } from "./hub-panel";
import { QueryClient } from "@tanstack/react-query";
import { panel } from "../hub/panel";
import { treatyHelper } from "@elysia/eden/helpers";
// One climb from `src/` stays inside the viewer's package, whatever its name.
import { local } from "../hub/src/panel";
export { panel, treatyHelper, local };
export { treaty, Part, render, QueryClient };
export type { Poll };
export const lazy = () => import("./view");
export const sync = require("./view");
