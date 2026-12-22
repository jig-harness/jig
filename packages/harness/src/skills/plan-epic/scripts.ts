// Scope: the `plan-epic` skill's scripts.
import type { Scripts } from "../script.ts";
import { exitOf } from "./lib/failure.ts";

export const SCRIPTS: Scripts = {
  "plan-epic": async () => {
    const { main } = await import("./plan-epic.ts");
    return () => exitOf(main);
  },
  sweep: async () => {
    const { main } = await import("./sweep.ts");
    return () => exitOf(main);
  },
};
