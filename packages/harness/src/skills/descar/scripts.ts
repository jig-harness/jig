// Scope: the `descar` skill's scripts.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "corpus-order": async () => (await import("./corpus-order.ts")).command,
  "open-pr-docs": async () => (await import("./open-pr-docs.ts")).command,
  "reading-list": async () => (await import("./reading-list.ts")).command,
};
