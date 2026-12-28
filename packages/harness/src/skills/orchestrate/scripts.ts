// Scope: the `orchestrate` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  notebook: async () => given((await import("./notebook.ts")).main),
  "start-way": async () => given((await import("./start-way.ts")).main),
};
