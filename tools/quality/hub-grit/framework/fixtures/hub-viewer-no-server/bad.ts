// expect: 6
import { Elysia } from "elysia";
import { node } from "elysia/node";
import { hub } from "@jig/hub";
import { run } from "@jig/dispatcher/handlers";
import { serve } from "../../hub/src/main";
export { Elysia, node, hub, run, serve };
export const lazy = () => import("@jig/integration");
