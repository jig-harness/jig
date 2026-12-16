/**
 * A pipe of the kernel's. The runtime connects a child with a pair of
 * sockets, and a socket belongs to the network it was made in: a check that
 * holds one could ask it about the host's network devices. A pipe belongs to
 * none.
 */
import { dlopen, ptr } from "bun:ffi";
import { Defect } from "../../plugin/shared/outcome.ts";

/** `O_CLOEXEC`: a started program has the end it is handed and no other. */
const CLOSE_ON_START = 0o2000000;

/** The descriptors of a new pipe's two ends, which the caller closes. */
export function openPipe(): { read: number; write: number } {
  const { symbols, close } = dlopen("libc.so.6", {
    pipe2: { args: ["ptr", "int"], returns: "int" },
  });
  try {
    const ends = new Int32Array(2);
    const made = symbols.pipe2(ptr(ends), CLOSE_ON_START) === 0;
    const [read, write] = ends;
    if (!made || read === undefined || write === undefined)
      throw new Defect("a pipe could not be made");
    return { read, write };
  } finally {
    close();
  }
}
