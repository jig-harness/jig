// Scope: the trusted front as a program. `start <front.json>` serves Relay to
// the person Tailscale Serve names, until SIGTERM or Ctrl+C.
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { privateSocket, readConfig } from "./config.ts";
import { createFront } from "./front.ts";

function start(file: string): void {
  const config = readConfig(file);
  const server = createFront(config);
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
  server.listen(privateSocket(config.socketPath), () =>
    console.log(
      JSON.stringify({
        listening: config.socketPath,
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
else if (command !== "start" || file === undefined)
  refuse("usage: main.js start <front.json>", 2);
else
  try {
    start(file);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    refuse(error.message, 1);
  }
