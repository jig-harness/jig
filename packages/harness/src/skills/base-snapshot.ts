// Scope: the two scripts of other skills that a review runs inside its base
// snapshot. They belong to no one skill here, so the table stands beside the
// skills' own, where `run.ts` joins them.
import { given, type Scripts } from "./script.ts";

export const SCRIPTS: Scripts = {
  "locate-rules": async () =>
    (await import("../../../../plugin/skills/adr/scripts/locate.ts")).main,
  "resolve-role": async () =>
    given(
      (await import("../../../../plugin/shared/pickup/resolve-role.ts")).main,
    ),
};
