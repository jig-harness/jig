// Scope: the `resolve-conflicts` skill's scripts.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "check-resolution": async () => (await import("./check-resolution.ts")).main,
  "conflict-map": async () => (await import("./conflict-map.ts")).main,
  events: async () => (await import("./events.ts")).main,
  history: async () => (await import("./history.ts")).main,
  "migration-plan": async () => (await import("./migration-plan.ts")).main,
  record: async () => (await import("./record.ts")).main,
  "start-merge": async () =>
    (await import("../../../../../plugin/shared/conflicts/start-merge.ts"))
      .main,
};
