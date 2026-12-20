// Scope: the `decide` skill's scripts.
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "decision-sheet": async () => {
    const { runCommand } = await import("./decision-sheet/decision-sheet.ts");
    return async () => runCommand(process.argv.slice(2));
  },
  "resolve-precedent": async () => {
    const { main } = await import("./resolve-precedent.ts");
    return async () =>
      main(process.argv.slice(2), consumerRoot(), Temporal.Now.instant());
  },
  "ste-lint": async () => (await import("./ste-lint/ste-lint.ts")).command,
};
