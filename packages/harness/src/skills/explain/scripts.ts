// Scope: the `explain` skill's script.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "explainer-sheet": async () =>
    (await import("./explainer-sheet/explainer-sheet.ts")).command,
};
