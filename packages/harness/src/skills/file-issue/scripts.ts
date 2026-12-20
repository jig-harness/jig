// Scope: the `file-issue` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "check-fields": async () => given((await import("./check-fields.ts")).main),
  "check-label-taxonomy": async () => {
    const { main } = await import("./check-label-taxonomy.ts");
    return async () => main(process.argv.slice(2));
  },
  "confirm-step": async () => (await import("./confirm-step.ts")).main,
  "hand-off": async () => given((await import("./hand-off.ts")).main),
  tracker: async () =>
    given(
      (await import("../../../../../plugin/skills/do-item/scripts/tracker.ts"))
        .main,
    ),
  "validate-labels": async () =>
    given((await import("./validate-labels.ts")).main),
};
