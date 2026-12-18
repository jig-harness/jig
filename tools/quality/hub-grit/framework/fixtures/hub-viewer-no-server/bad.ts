// expect: 9
import { Elysia } from "elysia";
import { node } from "elysia/node";
import { hub } from "@jig/hub";
import { run } from "@jig/dispatcher/handlers";
import { serve } from "../../hub/src/main";
import { cors } from "@elysia/cors";
import { open } from "@elysia/openapi/client";
import { main } from "../../../packages/hub/src/main";
export { cors, open, main };
export { Elysia, node, hub, run, serve };
export const lazy = () => import("@jig/integration");
