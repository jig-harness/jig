// Scope: the `accept-epic` skill's scripts.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "accept-epic": async () => (await import("./accept-epic.ts")).main,
};
