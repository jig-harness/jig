// Scope: the `adr` skill's scripts.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  locate: async () => (await import("./locate.ts")).command,
  "validate-rules": async () => (await import("./validate-rules.ts")).command,
};
