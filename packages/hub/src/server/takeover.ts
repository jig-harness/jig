import type { Server } from "node:http";
import type { Server as NetServer } from "node:net";

/** Serves the connections of a socket that has been listening since before
 * the recovery fence moved. The HTTP server starts its header and request
 * timeouts when it listens, so it is told it does. */
export function takeOver(server: Server, reservation: NetServer): void {
  reservation.on("connection", (socket) => server.emit("connection", socket));
  server.emit("listening");

  reservation.maxConnections = Number.POSITIVE_INFINITY;
}
