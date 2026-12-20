// Scope: the `priorities` skill's script.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  priorities: async () => ({
    label: "jig-priorities",
    run: (await import("./priorities.ts")).main,
  }),
};
