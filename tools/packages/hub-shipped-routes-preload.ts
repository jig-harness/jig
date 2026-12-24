// Scope: loaded before the installed Hub by the test of its routes. It writes
// down the route table that the unchanged bundle builds and the handlers that
// each listener looks a call up in, and changes no answer.
import { appendFileSync } from "node:fs";
import "./hub-sources-preload.ts";

const file = process.env.JIG_TEST_HANDLERS_FILE ?? "";
const hasOwn = Object.hasOwn;
const set = Map.prototype.set;

interface Mounted {
  readonly name: string;
  readonly tool?: string;
}
type Methods = Map<string, readonly Mounted[]>;

/** Every map from a path to a map of its methods: the route table of each listener. */
const tables = new Set<Map<string, Methods>>();
Map.prototype.set = function (key: unknown, value: unknown) {
  if (typeof key === "string" && key.startsWith("/") && value instanceof Map)
    tables.add(this);
  return set.call(this, key, value);
};

const routesIn = (table: Map<string, Methods>) =>
  [...table].flatMap(([path, methods]) =>
    [...methods].flatMap(([method, mounted]) =>
      mounted.map(({ name, tool }) => ({ method, path, name, tool })),
    ),
  );

const isTable = (value: object) =>
  Object.values(value).every((entry) => typeof entry === "function");
Object.hasOwn = (value: object, asked: PropertyKey) => {
  if (isTable(value)) {
    const names = Object.keys(value);
    const routes = [...tables].map(routesIn);
    appendFileSync(file, `${JSON.stringify({ asked, names, routes })}\n`);
  }
  return hasOwn(value, asked);
};
