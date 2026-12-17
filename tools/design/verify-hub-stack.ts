/** Run design experiments in isolation. Only the anchor trial uses Docker. */
import { cli, strictOptions } from "../../lib/cli.ts";

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        resilience: { type: "boolean" },
        anchor: { type: "boolean" },
        observability: { type: "string" },
      },
    },
    "bun tools/design/verify-hub-stack.ts --resilience | --anchor | --observability <trial-bundle>",
  );
  if (Object.keys(values).length !== 1) {
    console.error("Choose one experiment.");
    return 2;
  }
  if (values.resilience)
    await import("../../design/hub-stack/resilience/check.ts");
  if (values.anchor)
    await import("../../design/hub-stack/application/anchor.ts");
  if (values.observability !== undefined) {
    const { checkOutput } = await import(
      "../../design/hub-stack/observability/check.ts"
    );
    checkOutput(values.observability);
  }
  return 0;
}

if (import.meta.main) cli(main);
