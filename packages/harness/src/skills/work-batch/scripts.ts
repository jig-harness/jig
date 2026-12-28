// Scope: the `work-batch` skill's script.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  candidates: async () => ({
    label: "work-batch",
    run: given((await import("./candidates.ts")).main),
  }),
  "branch-check": async () => ({
    label: "work-batch",
    run: given((await import("./branch-check.ts")).main),
  }),
};
