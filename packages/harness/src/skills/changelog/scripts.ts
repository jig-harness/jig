// Scope: the `changelog` skill's scripts.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  check: async () => (await import("./check.ts")).main,
  "consumer-actions-record": async () =>
    (await import("./consumer-actions-record.ts")).main,
  convert: async () =>
    (await import("../../../../../plugin/shared/changelog/convert.ts"))
      .convertMain,
  lint: async () => (await import("./lint.ts")).main,
  release: async () => (await import("./release.ts")).main,
  "release-access": async () => (await import("./release-access.ts")).main,
  status: async () => (await import("./status.ts")).main,
  tag: async () => (await import("./tag.ts")).main,
};
