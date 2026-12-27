// Scope: whether a connection to an address opens from here. It is closed at
// once and nothing is sent over it. This file opens a connection and does
// nothing else, so the harness's use of the network stays easy to see.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { swallow } from "../../../plugin/shared/errors.ts";
import { isRefusal, type Reach, untested } from "./place-probe.ts";
import { errorName } from "./refusal.ts";

const DEADLINE_MS = 3_000;

export interface Address {
  readonly host: string;
  readonly port: number;
}

/** Whether this process's network has no interface but loopback, which an offline machine's still has. */
function onlyLoopback(): boolean {
  try {
    const names = readFileSync("/proc/net/dev", "utf8")
      .split("\n")
      .flatMap((line) => /^\s*([^\s:]+):/.exec(line)?.[1] ?? []);
    return names.length > 0 && names.every((name) => name === "lo");
  } catch (error) {
    swallow(error, "no list of interfaces here, so none is taken for missing");
    return false;
  }
}

/** Whether a connection to `address` opens. */
export function connectionReach(address: Address): Promise<Reach> {
  const { promise, resolve } = Promise.withResolvers<Reach>();
  const socket = connect({ ...address });
  const timer = setTimeout(
    () => resolve(untested(`no answer in ${DEADLINE_MS / 1000} s`)),
    DEADLINE_MS,
  );
  socket.once("connect", () => resolve({ is: "reachable" }));
  socket.once("error", (error) =>
    resolve(
      isRefusal(error) || onlyLoopback()
        ? { is: "denied" }
        : untested(errorName(error)),
    ),
  );
  return promise.finally(() => {
    clearTimeout(timer);
    socket.destroy();
  });
}
