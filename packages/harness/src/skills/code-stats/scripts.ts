// Scope: the `code-stats` skill's script.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "code-stats": async () => (await import("./code-stats.ts")).main,
};
