// expect: 6
import { viewer } from "./types/viewer";
import { type host } from "../types/host";
import * as routes from "./types/viewer.d.ts";
import "./types/viewer";
import { viewer as js } from "./types/viewer.js";
import { host as index } from "./types/host/index";
export { viewer, host, routes };
