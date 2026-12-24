// Scope: loaded before the installed Hub by the test of its routes. It writes
// down the names of the handlers that each listener looks a call up in, from
// the unchanged bundle's own lookup, and changes no answer.
import { appendFileSync } from "node:fs";
import "./hub-sources-preload.ts";

const file = process.env.JIG_TEST_HANDLERS_FILE ?? "";
const hasOwn = Object.hasOwn;
const isTable = (value: object) =>
  Object.values(value).every((entry) => typeof entry === "function");
Object.hasOwn = (value: object, asked: PropertyKey) => {
  if (isTable(value))
    appendFileSync(
      file,
      `${JSON.stringify({ asked, names: Object.keys(value) })}\n`,
    );
  return hasOwn(value, asked);
};
