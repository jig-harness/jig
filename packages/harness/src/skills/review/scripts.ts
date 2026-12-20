// Scope: the `review` skill's own scripts.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "policy-shell": async () => (await import("./policy-shell.ts")).main,
  review: async () => (await import("./review.ts")).main,
  "select-lenses": async () => (await import("./select-lenses.ts")).main,
  "summarize-lenses": async () => (await import("./summarize-lenses.ts")).main,
};
