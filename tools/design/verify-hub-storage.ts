/**
 * Run the self-contained storage checks. Only the optional trial and
 * benchmark start an isolated local database with Docker.
 */
import { cli, strictOptions } from "../../lib/cli.ts";
import { checkStorage } from "../../design/hub-storage/check.ts";
import { checkAuthority } from "../../design/hub-storage/check-authority.ts";

function optionError(values: {
  reverse?: boolean;
  smoke?: boolean;
  benchmark?: boolean;
}): string | undefined {
  return (values.reverse || values.smoke) && !values.benchmark
    ? "--reverse and --smoke require --benchmark"
    : undefined;
}

async function runChecks(values: {
  trial?: boolean;
  benchmark?: boolean;
  reverse?: boolean;
  smoke?: boolean;
}): Promise<void> {
  await checkStorage();
  checkAuthority();
  if (values.trial) await import("../../design/hub-storage/trial/run.ts");
  if (values.benchmark) {
    const { benchmark, parseOptions } = await import(
      "../../design/hub-storage/benchmark/run.ts"
    );
    await benchmark(
      parseOptions([
        ...(values.smoke ? ["--smoke"] : []),
        ...(values.reverse ? ["--reverse"] : []),
      ]),
    );
  }
}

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
  const error = optionError(values);
  if (error !== undefined) {
    console.error(error);
    return 2;
  }
  await runChecks(values);
  return 0;
}

if (import.meta.main) cli(main);
