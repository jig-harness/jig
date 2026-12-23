/**
 * Host-id sharing helper for resource lock occupancy tests: gives a waiter
 * child's isolated home the parent process's per-user host id when that file
 * is what supplied the parent's host id.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { swallow } from "../errors.ts";
import { thisHost } from "../liveness.ts";

/** Matches the format accepted by `userHostId()` in `plugin/shared/liveness.ts`. */
const HOST_ID_TEXT = /^[0-9a-f-]{32,36}$/;
const MAX_HOST_ID_BYTES = 256;

function hashHostId(raw: string): string {
  return createHash("sha256")
    .update(`jig host id\0${raw}`)
    .digest("hex")
    .slice(0, 32);
}

function readUserHostIdFile(source: string): string | null {
  let fd: number | undefined;
  try {
    // Nonblocking open keeps a FIFO with no writer from stalling the fixture.
    fd = openSync(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_HOST_ID_BYTES) return null;
    const buffer = Buffer.alloc(MAX_HOST_ID_BYTES);
    const bytes = readSync(fd, buffer, 0, MAX_HOST_ID_BYTES, 0);
    return buffer.toString("utf8", 0, bytes).trim();
  } catch (error) {
    swallow(error, "the user host id file is unavailable; nothing to share");
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (error) {
        swallow(error, "closing the user host id file descriptor failed");
      }
    }
  }
}

/**
 * Give the child's isolated home this process's host id when the per-user
 * host-id file is what supplied it, so the waiter it writes is judged on this
 * host. An unusable or unrelated host-id path is ignored.
 */
export function shareHostId(dir: string): void {
  const { hostId } = thisHost();
  if (hostId === "") return;
  const source = join(homedir(), ".local", "state", "jig", "host-id");
  const raw = readUserHostIdFile(source);
  if (raw === null || !HOST_ID_TEXT.test(raw) || hashHostId(raw) !== hostId) {
    return;
  }
  const state = join(dir, ".local", "state", "jig");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(join(state, "host-id"), `${raw}\n`, { mode: 0o600 });
}
