// Scope: two scripts a follow-up starts as programs of their own, whose skills
// still keep them in the plugin. Each leaves here when its skill's scripts move
// into the harness with a table of their own.
import { type Scripts, taking } from "./script.ts";

export const CHANGE_AREAS: Scripts = {
  resolve: async () =>
    taking(
      (
        await import(
          "../../../../plugin/skills/change-areas/scripts/lib/cli.ts"
        )
      ).runCli,
    ),
};

export const CHANGELOG: Scripts = {
  status: async () =>
    taking(
      (await import("../../../../plugin/skills/changelog/scripts/status.ts"))
        .main,
    ),
};
