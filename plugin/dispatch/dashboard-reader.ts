/** The installed dashboard's one reader, private access record and renewal boundary. */
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { withFileLock } from "../shared/file-lock.ts";
import { registerSignalHandler } from "../shared/cleanup.ts";
import {
  ownIdentity,
  isAliveSync,
  decodeIdentity,
  type ProcessIdentity,
} from "../shared/liveness.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { serveDashboard } from "./dashboard.ts";
import type { ActSettings } from "./lib/dashboard-acts.ts";
import type { DashboardHub } from "./lib/dashboard-config.ts";
import type { ViewerScope } from "./lib/dashboard-viewer-scope.ts";
import { parseListen, type Listen } from "./lib/listen.ts";
import { existingStateDb } from "./lib/state.ts";
import { stateRoot } from "./receipts.ts";

export function readerRoot(): string {
  return join(stateRoot(), "dashboard");
}
function causeCode(cause: unknown): string | undefined {
  const code =
    cause && typeof cause === "object" && "code" in cause
      ? (cause as { code?: unknown }).code
      : undefined;
  return typeof code === "string" ? code : undefined;
}

/** A safe classification of a failure: its error name, never its text, which can carry a private address. */
export function causeDetail(cause: unknown): string {
  return cause instanceof Error && cause.name ? ` (${cause.name})` : "";
}

/** Absence of the marker is `null`; any other read failure is a failure, never an absence. */
export function readGeneration(
  root = readerRoot(),
): Outcome<string | null, "generation-unreadable"> {
  try {
    return ok(readFileSync(join(root, "enabled"), "utf8"));
  } catch (cause) {
    const code = causeCode(cause);
    if (code === "ENOENT") return ok(null);
    return failed(
      "generation-unreadable",
      `dashboard installation marker cannot be read${code ? ` (${code})` : ""}`,
      cause,
    );
  }
}
/** Reads the marker, printing why when it cannot be read. */
export function reportGeneration(root: string) {
  const read = readGeneration(root);
  if (!read.ok) console.error(read.failure.reason);
  return read;
}

interface Access {
  url: string;
  identity: ProcessIdentity;
  configuration: string;
  /** The `jig.ts` the reader started from; absent in a record an earlier release wrote. */
  entry?: string;
}

export function readerSettings(
  listen: Listen,
  requireToken: boolean,
  allowedHosts: readonly string[],
  socket: string | null = null,
  acts: ActSettings | null = null,
  hub: DashboardHub | null = null,
  viewerGrants: readonly ViewerScope[] | null = null,
): string {
  // The socket, acts, hub and viewer grants join the fingerprint only when set,
  // so a host without them keeps the fingerprint its running reader recorded.
  return createHash("sha256")
    .update(
      JSON.stringify({
        listen,
        requireToken,
        allowedHosts,
        ...(socket === null ? {} : { socket }),
        ...(acts === null ? {} : { acts }),
        ...(hub === null ? {} : { hub }),
        ...(viewerGrants === null ? {} : { viewerGrants }),
      }),
    )
    .digest("hex");
}

function ownerOnly(fd: number): boolean {
  const stat = fstatSync(fd);
  return (
    stat.isFile() &&
    (stat.mode & 0o077) === 0 &&
    stat.uid === process.getuid?.()
  );
}

function privateReaderUrl(raw: string): boolean {
  const url = new URL(raw);
  return (
    url.protocol === "http:" &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    parseListen(url.host).ok
  );
}

function accessFromRecord(
  value: Record<string, unknown>,
): Outcome<Access, "unavailable"> {
  const identity = decodeIdentity(value.identity);
  if (
    identity === null ||
    typeof value.url !== "string" ||
    typeof value.configuration !== "string"
  )
    return failed("unavailable", "dashboard access record cannot be read");
  if (!privateReaderUrl(value.url))
    return failed(
      "unavailable",
      "dashboard access record names no private reader",
    );
  const alive = isAliveSync(identity);
  if (!alive.ok || alive.value.state !== "alive")
    return failed(
      "unavailable",
      "dashboard reader is not confirmed running; inspect --status and scheduler logs",
    );
  return ok({
    url: value.url,
    identity,
    configuration: value.configuration,
    ...(typeof value.entry === "string" ? { entry: value.entry } : {}),
  });
}

/** Never puts the credential in a diagnostic, even when its file is malformed. */
export function readAccess(
  root = readerRoot(),
): Outcome<Access, "unavailable"> {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(root, "access.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    if (!ownerOnly(fd))
      return failed(
        "unavailable",
        "dashboard access record must be an owner-only regular file",
      );
    return accessFromRecord(JSON.parse(readFileSync(fd, "utf8")));
  } catch (cause) {
    const code = causeCode(cause);
    return failed(
      "unavailable",
      code === "ENOENT"
        ? "no readable live dashboard access record; inspect --status"
        : `dashboard access record is unreadable${code ? ` (${code})` : ""}; inspect --status`,
      cause,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What the installed reader serves: its address, socket, acts, data and token rule. */
function servedAs(
  options: Parameters<typeof keepDashboard>[0],
): Parameters<typeof serveDashboard>[0] {
  return {
    listen: options.listen,
    ...(options.socket == null ? {} : { socket: options.socket }),
    ...(options.acts == null ? {} : { acts: options.acts }),
    ...(options.hub == null ? {} : { hub: options.hub }),
    ...(options.viewerGrants == null
      ? {}
      : { viewerGrants: options.viewerGrants }),
    ...(options.dataRoot === undefined ? {} : { root: options.dataRoot }),
    ...(options.requireToken
      ? {}
      : { token: null, allowedHosts: options.allowedHosts }),
  };
}

/** Holds one machine-local lease through the whole server lifetime; cron overlaps skip. */
export async function keepDashboard(options: {
  listen: Listen;
  requireToken: boolean;
  allowedHosts: readonly string[];
  /** The private Unix socket to listen on as well; `null` for none. */
  socket?: string | null;
  /** Who may act through that socket; `null` or absent for no act route. */
  acts?: ActSettings | null;
  /** Optional hub feed source (`dashboard.hub`); `null` or absent for local SQLite. */
  hub?: DashboardHub | null;
  /** Server-side viewer grants (`dashboard.grants`); `null` or absent for the owner view. */
  viewerGrants?: readonly ViewerScope[] | null;
  /** The `jig.ts` this reader runs, recorded so a status can compare it with the installed copy. */
  entry?: string;
  root?: string;
  dataRoot?: string;
  /** False when configuration or the installed copy changed: the timer starts its replacement. */
  current: () => Promise<boolean>;
  pollMs?: number;
}): Promise<number> {
  const root = options.root ?? readerRoot();
  const configuration = readerSettings(
    options.listen,
    options.requireToken,
    options.allowedHosts,
    options.socket ?? null,
    options.acts ?? null,
    options.hub ?? null,
    options.viewerGrants ?? null,
  );
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const marker = reportGeneration(root);
  if (!marker.ok) return 1;
  const generation = marker.value;
  if (generation === null) return 0;
  const result = await withFileLock(
    root,
    async () => {
      // An uninstall may have won while this tick waited for the lease.
      const current = reportGeneration(root);
      if (!current.ok) return 1;
      if (current.value !== generation) return 0;
      if (options.hub == null) existingStateDb(options.dataRoot);
      const started = (() => {
        try {
          return ok(serveDashboard(servedAs(options)));
        } catch (cause) {
          return failed(
            "not-listening",
            "Dashboard reader could not listen; stop a foreground reader on this address or inspect dashboard.listen",
            cause,
          );
        }
      })();
      if (!started.ok) {
        console.error(
          `${started.failure.reason}${causeDetail(started.failure.cause)}`,
        );
        return 1;
      }
      const dashboard = started.value;
      const access = join(root, "access.json");
      let stop = false;
      let finished!: () => void;
      const stopped = new Promise<void>((resolve) => {
        finished = resolve;
      });
      using cancellation = registerSignalHandler(async () => {
        stop = true;
        await stopped;
      });
      void cancellation;
      try {
        const temporary = `${access}.${process.pid}.tmp`;
        try {
          writeFileSync(
            temporary,
            JSON.stringify({
              url: dashboard.url,
              identity: ownIdentity(),
              ...(options.entry === undefined ? {} : { entry: options.entry }),
              configuration,
            }),
            { mode: 0o600, flag: "wx" },
          );
          renameSync(temporary, access);
        } finally {
          rmSync(temporary, { force: true });
        }
        console.log(
          "jig dashboard reader: listening; use jig dispatch dashboard --access for its private URL",
        );
        // An unreadable marker is a failure to report, never an uninstall.
        let code = 0;
        while (!stop) {
          const marker = reportGeneration(root);
          if (!marker.ok) {
            code = 1;
            break;
          }
          if (marker.value !== generation || !(await options.current())) break;
          await Bun.sleep(options.pollMs ?? 1000);
        }
        return code;
      } finally {
        try {
          dashboard.stop();
          rmSync(access, { force: true });
        } finally {
          // Signal handlers await this promise; cleanup failures must never
          // strand their acknowledgement.
          finished();
        }
      }
    },
    { root, name: "reader", waitMs: 100 },
  );
  return result?.value ?? 0;
}
