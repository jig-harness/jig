// expect: 11
// at: 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 17
// path: packages/app/src/components/card.ts
import { Elysia } from "elysia";
import { node } from "elysia/node";
import { hub } from "@jig/hub";
import { run } from "@jig/dispatcher/handlers";
// From `src/components/`, three climbs reach a sibling package.
import { serve } from "../../../hub/src/main";
import { cors } from "@elysia/cors";
import { open } from "@elysia/openapi/client";
import { main } from "../../../../packages/hub/src/main";
import server = require("@jig/hub");
export const loaded = require("elysia");
export { cors, open, main };
export { Elysia, node, hub, run, serve, server };
export const lazy = () => import("@jig/integration");
