/**
 * Run the self-contained storage checks. Only the optional trial and
 * benchmark start an isolated local database with Docker.
 */
import { cli, strictOptions } from "../../lib/cli.ts";

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        trial: { type: "boolean" },
        benchmark: { type: "boolean" },
        reverse: { type: "boolean" },
        smoke: { type: "boolean" },
      },
    },
    "bun tools/design/verify-hub-storage.ts [--trial] [--benchmark [--reverse] [--smoke]]",
  );
  if ((values.reverse || values.smoke) && !values.benchmark) {
    console.error("--reverse and --smoke require --benchmark");
    return 2;
  }
  await import("../../design/hub-storage/check.ts");
  await import("../../design/hub-storage/check-authority.ts");
  if (values.trial) await import("../../design/hub-storage/trial/run.ts");
  if (values.benchmark)
    await import("../../design/hub-storage/benchmark/run.ts");
  return 0;
}

if (import.meta.main) cli(main);
