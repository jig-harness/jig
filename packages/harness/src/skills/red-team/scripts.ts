// Scope: the `red-team` skill's script.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "red-team": async () => (await import("./red-team.ts")).main,
};
