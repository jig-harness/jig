// Scope: the `change-areas` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  check: async () => ({
    label: "change-areas",
    run: given(
      (await import("../../../../../plugin/shared/change-areas/cli.ts"))
        .runCheck,
    ),
  }),
  resolve: async () => ({
    label: "change-areas",
    run: given(
      (await import("../../../../../plugin/shared/change-areas/cli.ts")).runCli,
    ),
  }),
};
