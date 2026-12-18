// expect: 0
// path: packages/app/src/components/card.ts
import { treaty } from "@elysia/eden";
import { Part } from "@jig/protocol";
import type { Poll } from "./contract";
import { render } from "./hub-panel";
import { QueryClient } from "@tanstack/react-query";
import { panel } from "../hub/panel";
import { treatyHelper } from "@elysia/eden/helpers";
// From `src/components/`, two climbs stay inside the viewer's package, whatever
// the folders are named.
import { local } from "../../hub/src/panel";
import { sibling } from "../hub/src/panel";
export { panel, treatyHelper, local, sibling };
export { treaty, Part, render, QueryClient };
export type { Poll };
export const lazy = () => import("./view");
export const sync = require("./view");
