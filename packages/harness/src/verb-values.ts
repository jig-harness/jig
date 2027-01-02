// Scope: the value parsers of the verbs' options.
import { resolve } from "node:path";
import {
  message,
  type ValueParser,
} from "../../../plugin/shared/vendor/optique.mjs";
import { toolFrom } from "./install-args.ts";
import type { RequestedTool } from "./record.ts";

/** A folder, resolved against the working directory. */
export const absoluteDirectory: ValueParser<"sync", string> = {
  mode: "sync",
  metavar: "FOLDER",
  placeholder: "",
  parse: (input) =>
    input.length === 0 || input.startsWith("--")
      ? {
          success: false,
          error: message`Expected a folder, but got ${input === "" ? "nothing" : `the option ${input}`}.`,
        }
      : { success: true, value: resolve(input) },
  format: (value) => value,
};

/** A release's number. */
export const releaseNumber: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "RELEASE",
  placeholder: 1,
  parse: (input) =>
    /^[1-9]\d*$/.test(input) && Number.isSafeInteger(Number(input))
      ? { success: true, value: Number(input) }
      : {
          success: false,
          error: message`Expected the number of a release, such as 7, but got ${input}.`,
        },
  format: String,
};

/** `ID=PLUGIN-ROOT,PROGRAM`, as `jig install --tool` reads it. */
export const requestedToolValue: ValueParser<"sync", RequestedTool> = {
  mode: "sync",
  metavar: "ID=ROOT,PROGRAM",
  placeholder: { id: "claude-code", pluginRoot: "/", program: "/" },
  parse: (input) => {
    const read = toolFrom(input);
    return read.ok
      ? { success: true, value: read.value }
      : {
          success: false,
          error: message`Expected ID=PLUGIN-ROOT,PROGRAM with absolute paths and a known tool, but got ${input}.`,
        };
  },
  format: (value) => `${value.id}=${value.pluginRoot},${value.program}`,
};
