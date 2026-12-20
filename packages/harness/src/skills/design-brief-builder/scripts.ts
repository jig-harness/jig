// Scope: the `design-brief-builder` skill's script.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  handback: async () => (await import("./handback.ts")).command,
};
