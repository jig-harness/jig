// Scope: the `jig` skill's script.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "report-bug": async () => (await import("./report-bug.ts")).main,
};
