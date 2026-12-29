import {
  isViewerError,
  viewerError,
  viewerExit,
} from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import { HUB_USAGE, type Invocation, parseHubArgs } from "./arguments.ts";
import { connectHub, type HubClient } from "./client.ts";
import { runExport } from "./export.ts";
import { ioReason } from "./io-errors.ts";
import { refuseUnnamed } from "./shown-target.ts";
import { runWatch } from "./watch.ts";

function output(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => {
      if (error)
        reject(
          viewerError(
            "dependency-unavailable",
            ioReason("Could not write Hub output", error),
          ),
        );
      else resolve();
    });
  });
}

async function report(error: ErrorEnvelope, machine: boolean): Promise<number> {
  if (machine) await output(`${JSON.stringify(error)}\n`);
  else console.error(`${error.payload.code}: ${error.payload.reason}`);
  return viewerExit(error.payload.code);
}

type Call = Extract<Invocation, { kind: "call" }>;

/** Send one command, unless it leaves open what it would change. */
async function runCall(
  client: HubClient,
  call: Call,
  machine: boolean,
): Promise<number> {
  const hello = await client.hello();
  if (!hello.ok) return await report(hello.error, machine);
  const unnamed = await refuseUnnamed(call, client);
  if (unnamed) {
    const exit = await report(unnamed.error, machine);
    for (const line of unnamed.lines) console.error(line);
    return exit;
  }
  const result =
    call.route === "viewer.hello"
      ? hello
      : await client.call(call.route, call.request);
  if (!result.ok) return await report(result.error, machine);
  await output(
    `${JSON.stringify(result.reply, null, machine ? undefined : 2)}\n`,
  );
  return 0;
}

export async function runHub(
  argv: readonly string[],
  env = process.env,
): Promise<number> {
  const machine = argv.includes("--json") || argv.includes("--jsonl");
  const signal = new AbortController().signal;
  try {
    const parsed = parseHubArgs(argv);
    if (parsed.kind === "help") {
      await output(HUB_USAGE);
      return 0;
    }
    if (parsed.kind === "invalid") return await report(parsed.error, machine);
    const connection = connectHub(env, signal);
    if ("error" in connection)
      return await report(connection.error, parsed.kind === "call" && machine);
    const { client } = connection;
    if (parsed.kind === "watch") {
      const error = await runWatch(client, parsed.options, signal, output);
      return error === undefined ? 0 : await report(error, false);
    }
    if (parsed.kind === "export") {
      const { collections } = parsed;
      const error = await runExport(client, collections, signal, output);
      // Standard output holds the copy, so a refusal is told beside it.
      return error === undefined ? 0 : await report(error, false);
    }
    return await runCall(client, parsed, machine);
  } catch (error) {
    return report(
      isViewerError(error)
        ? error
        : viewerError("internal-defect", "The Hub command failed locally."),
      false,
    );
  }
}
