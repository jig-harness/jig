// expect: 16
// at: 3, 4, 5, 6, 7, 8, 10, 11, 13, 14, 16, 17, 18, 19, 20, 21
import { viewer } from "./types/viewer";
import { type host } from "../types/host";
import * as routes from "./types/viewer.d.ts";
import "./types/viewer";
import { viewer as js } from "./types/viewer.js";
import { host as index } from "./types/host/index";
// A default import named `type` is a value import, whatever the spelling.
import type from "./types/viewer";
import type, { more } from "./types/viewer";
// The declarations may sit deeper or carry another name.
import { nested } from "./types/viewer/dashboard";
import { snake } from "./types/viewer_routes.d.ts";
// A runtime edge to the module is as much an import as the statement.
export * from "./types/viewer";
export { viewer as again } from "./types/viewer";
export * as ns from "./types/viewer";
export const lazy = () => import("./types/viewer");
export const sync = require("./types/viewer");
import eq = require("./types/viewer");
export { viewer, host, routes, js, index, type, more, nested, snake, eq };
