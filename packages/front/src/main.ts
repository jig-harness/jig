// Scope: the trusted front as a program. `start <front.json>` serves Relay to
// the person Tailscale names, until SIGTERM or Ctrl+C.
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { buildLine } from "@jig/protocol/build-identity";
import { privateSocket, readConfig } from "./config.ts";
import { createFront } from "./front.ts";
import { createOwnNameFront, privateAddress } from "./own-name.ts";

async function start(file: string): Promise<void> {
  const config = readConfig(file);
  const behindServe = "socketPath" in config;
  const server = behindServe ? createFront(config) : createOwnNameFront(config);
  const at = behindServe
    ? { path: privateSocket(config.socketPath) }
    : await privateAddress(config);
  const signals = ["SIGTERM", "SIGINT"] as const;
  const stop = () => {
    for (const signal of signals) process.off(signal, stop);
    server.close();
    server.closeAllConnections();
  };
  server.on("error", (error) => {
    stop();
    refuse(error.message, 1);
  });
  for (const signal of signals) process.on(signal, stop);
  server.listen(at, () =>
    console.log(
      JSON.stringify({
        listening: "path" in at ? at.path : `${at.host} port ${at.port}`,
        open: config.dashboardOrigin,
      }),
    ),
  );
}

function refuse(reason: string, code: number): void {
  console.error(`jig-front: ${reason}`);
  process.exitCode = code;
}

const [command, file] = process.argv.slice(2);
if (command === undefined)
  console.log(
    JSON.stringify({
      package: "@jig/front",
      protocol: PROTOCOL_VERSION,
      messages: MESSAGE_KINDS.length,
    }),
  );
else if (command === "--version")
  console.log(buildLine("jig-front", PROTOCOL_VERSION));
else if (command !== "start" || file === undefined)
  refuse("usage: main.js start <front.json>", 2);
else
  try {
    await start(file);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    refuse(error.message, 1);
  }
