import { viewerError, viewerExit } from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import { HUB_USAGE, parseHubArgs } from "./arguments.ts";
import { connectHub } from "./client.ts";
import { runWatch } from "./watch.ts";

function output(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

async function report(error: ErrorEnvelope, machine: boolean): Promise<number> {
  if (machine) await output(`${JSON.stringify(error)}\n`);
  else console.error(`${error.payload.code}: ${error.payload.reason}`);
  return viewerExit(error.payload.code);
}

export async function runHub(
  argv: readonly string[],
  env = process.env,
): Promise<number> {
  const parsed = parseHubArgs(argv);
  const machine = argv.includes("--json") || argv.includes("--jsonl");
  if (parsed.kind === "help") {
    await output(HUB_USAGE);
    return 0;
  }
  if (parsed.kind === "invalid") return report(parsed.error, machine);
  const signal = new AbortController().signal;
  try {
    const connection = connectHub(env, signal);
    if ("error" in connection)
      return report(connection.error, parsed.kind !== "watch" && machine);
    const { client } = connection;
    if (parsed.kind === "watch") {
      const error = await runWatch(client, parsed.options, signal, output);
      return error === undefined ? 0 : report(error, false);
    }

    const hello = await client.hello();
    if (!hello.ok) return report(hello.error, machine);
    const result =
      parsed.route === "viewer.hello"
        ? hello
        : await client.call(parsed.route, parsed.request);
    if (!result.ok) return report(result.error, machine);
    await output(
      `${JSON.stringify(result.reply, null, machine ? undefined : 2)}\n`,
    );
    return 0;
  } catch {
    return report(
      viewerError("dependency-unavailable", "Could not write Hub output."),
      false,
    );
  }
}
