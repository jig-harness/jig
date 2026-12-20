// Scope: the `reflect` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "filesystem-store": async () => ({
    label: "filesystem-store.ts",
    run: given((await import("./filesystem-store.ts")).main),
  }),
  "github-store": async () => ({
    label: "github-store.ts",
    run: given((await import("./github-store.ts")).main),
  }),
  journal: async () => ({
    label: "journal.ts",
    run: given(
      (
        await import(
          "../../../../../plugin/shared/reflection/journal-command.ts"
        )
      ).main,
    ),
  }),
  "notion-store": async () => ({
    label: "notion-store.ts",
    run: given((await import("./notion-store.ts")).main),
  }),
  reflect: async () => ({
    label: "reflect.ts",
    run: given((await import("./reflect.ts")).main),
  }),
  store: async () => ({
    label: "store.ts",
    run: given((await import("./store.ts")).main),
  }),
  "store-contract": async () => ({
    label: "store-contract.ts",
    run: given((await import("./store-contract.ts")).main),
  }),
};
