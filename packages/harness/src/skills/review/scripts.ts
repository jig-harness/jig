// Scope: the `review` skill's scripts, and the two of other skills it runs
// inside its base snapshot.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "locate-rules": async () =>
    (await import("../../../../../plugin/skills/adr/scripts/locate.ts")).main,
  "policy-shell": async () => (await import("./policy-shell.ts")).main,
  "resolve-role": async () =>
    (
      await import(
        "../../../../../plugin/skills/do-item/scripts/resolve-role.ts"
      )
    ).main,
  review: async () => (await import("./review.ts")).main,
  "select-lenses": async () => (await import("./select-lenses.ts")).main,
  "summarize-lenses": async () => (await import("./summarize-lenses.ts")).main,
};
