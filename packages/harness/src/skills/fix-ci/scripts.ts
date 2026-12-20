// Scope: the `fix-ci` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "consumer-config": async () => (await import("./consumer-config.ts")).main,
  "parse-ci-log": async () => given((await import("./parse-ci-log.ts")).main),
  "probe-base": async () => {
    const { main } = await import("./probe-base.ts");
    return () => main();
  },
};
