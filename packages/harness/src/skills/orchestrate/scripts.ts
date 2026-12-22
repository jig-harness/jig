// Scope: the `orchestrate` skill's script.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  notebook: async () => given((await import("./notebook.ts")).main),
};
