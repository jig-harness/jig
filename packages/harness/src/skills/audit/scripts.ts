// Scope: the `audit` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "config-fit": async () => (await import("./config-fit.ts")).command,
  record: async () => (await import("./record.ts")).command,
  report: async () => (await import("./report.ts")).command,
  score: async () => (await import("./score.ts")).command,
  scratch: async () => ({
    label: "scratch.ts",
    run: given((await import("./scratch.ts")).main),
  }),
};
