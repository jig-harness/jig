// Scope: the `docs` skill's scripts: the whole pass, and each of its gates as
// the command line a hook or a CI job runs.
import type { Scripts } from "../script.ts";
import { exitOf } from "./lib/docs.ts";

export const SCRIPTS: Scripts = {
  "check-deferrals": async () => {
    const { run } = await import("./deferral-references/check-deferrals.ts");
    return () => exitOf(() => run(process.argv.slice(2)));
  },
  "check-descarring-scars": async () => {
    const { checkDescarring } = await import(
      "./scar-lint/check-descarring-scars.ts"
    );
    return () => exitOf(() => checkDescarring());
  },
  docs: async () => {
    const { runDocs } = await import("./docs.ts");
    return () => exitOf(() => runDocs(process.argv.slice(2)));
  },
  "frontmatter-check": async () => {
    const { checkFrontmatter } = await import(
      "./frontmatter-check/frontmatter-check.ts"
    );
    return () => exitOf(() => checkFrontmatter());
  },
  "generate-index": async () => {
    const { runIndex } = await import("./index/generate-index.ts");
    return () => exitOf(() => runIndex());
  },
  regenerate: async () => {
    const { regenerate } = await import("./index/regenerate.ts");
    return () => exitOf(() => regenerate());
  },
  "stale-last-updated": async () => {
    const { checkStale } = await import(
      "./stale-last-updated/stale-last-updated.ts"
    );
    return () => exitOf(() => checkStale());
  },
};
