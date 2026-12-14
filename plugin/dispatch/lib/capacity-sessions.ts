/**
 * The capacity report's session files: each dispatch account's, listed
 * through its harness's `telemetry` (ADR-0026), read once however many
 * accounts' directories share the store they are in, and merged into the
 * session they count toward: a subagent's file into its parent's session,
 * so its tokens follow its parent's launch.
 *
 * A file or directory that does not read is left out and reported with its
 * cause (`capacity-unread.ts`); a listing that stopped at its bound marks
 * its account `truncated`. A throw from a harness's reader is a defect, not
 * an unread file: only the read itself is caught.
 */
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import type {
  HarnessTelemetry,
  QuotaReading,
  SessionListing,
  SessionTelemetry,
} from "../../shared/agent-harness/port.ts";
import { addToModel } from "../../shared/agent-harness/token-anatomy.ts";
import type { TelemetryGap } from "../../shared/capacity/snapshot.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import { forEachDirEntry } from "../../skills/drive-pr/scripts/lib/quota/types.ts";
import type { CapacityWindow, SessionFacts } from "./capacity-core.ts";
import type { UnreadLog } from "./capacity-unread.ts";
import type { MachineAccount } from "./machine-config.ts";

/** The size of one read of a session file. */
const CHUNK = 1024 * 1024;

type Reader = HarnessTelemetry["reader"];

interface ListedFile {
  session: string;
  reader: Reader;
  /** The accounts whose directories hold it: several where they share one store. */
  accounts: Set<string>;
}

/** Each line of the file at `path`, a chunk at a time so a large transcript is never held whole; or why the file did not read. What `onLine` throws is not caught. */
export function forEachLine(
  path: string,
  onLine: (line: string) => void,
): Outcome<null, "unreadable"> {
  const opened = attempt("unreadable", "it did not open", () =>
    openSync(path, "r"),
  );
  if (!opened.ok) return opened;
  const fd = opened.value;
  try {
    const buffer = Buffer.alloc(CHUNK);
    let carry = "";
    for (;;) {
      const read = attempt("unreadable", "it did not read to its end", () =>
        readSync(fd, buffer, 0, CHUNK, null),
      );
      if (!read.ok) return read;
      if (read.value === 0) break;
      const lines = (carry + buffer.toString("utf8", 0, read.value)).split(
        "\n",
      );
      carry = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    }
    if (carry !== "") onLine(carry);
    return ok(null);
  } finally {
    closeSync(fd);
  }
}

/** One account's session files, or why its sessions are not read. */
function accountListing(
  account: MachineAccount,
  window: CapacityWindow,
): { listing: SessionListing; reader: Reader } | TelemetryGap {
  const harness = harnessNamed(account.vendor);
  if (harness === null) return "unknown-harness";
  const telemetry = harness.telemetry;
  if (!harness.capabilities.telemetry || telemetry === undefined)
    return "no-telemetry";
  const listed = telemetry.sessionFiles(
    account.configDir,
    window.sinceMs,
    forEachDirEntry,
  );
  return listed.ok
    ? { listing: listed.value, reader: telemetry.reader }
    : "not-supplied";
}

/** Add `listing`'s files under their real paths, so a store several accounts share is read once. */
function addFiles(
  files: Map<string, ListedFile>,
  listing: SessionListing,
  name: string,
  reader: Reader,
  unread: UnreadLog,
  partial: Set<string>,
): void {
  for (const { path, cause } of listing.unread) {
    unread.add("sessionFiles", path, cause);
    partial.add(name);
  }
  for (const file of listing.files) {
    const real = attempt("unreadable", "its real path did not read", () =>
      realpathSync(file.path),
    );
    if (!real.ok) {
      const code = (real.failure.cause as NodeJS.ErrnoException | undefined)
        ?.code;
      if (code !== "ENOENT") {
        unread.add("sessionFiles", file.path, real.failure.reason);
        partial.add(name);
      }
      continue;
    }
    const entry = files.get(real.value) ?? {
      session: file.session,
      reader,
      accounts: new Set<string>(),
    };
    entry.accounts.add(name);
    files.set(real.value, entry);
  }
}

/** Each dispatch account's session files over the window, once per file, and why an account's were not listed whole. */
export function listSessionFiles(
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  window: CapacityWindow,
  unread: UnreadLog,
): {
  files: Map<string, ListedFile>;
  gaps: Map<string, TelemetryGap | null>;
  /** The accounts with a session file or directory that did not read, or a listing that reached its bound. */
  partial: Set<string>;
} {
  const partial = new Set<string>();
  const files = new Map<string, ListedFile>();
  const gaps = new Map<string, TelemetryGap | null>();
  for (const account of accounts) {
    const name = names.get(account.name) as string;
    const listed = accountListing(account, window);
    if (typeof listed === "string") {
      gaps.set(name, listed);
      continue;
    }
    gaps.set(name, listed.listing.truncated ? "truncated" : null);
    if (listed.listing.truncated) {
      // Files past the listing's bound were not listed, so this account's
      // sessions and the totals they feed are a floor, never exact.
      unread.add(
        "sessionFiles",
        account.configDir,
        "its session listing reached its bound, so files past it were not listed",
      );
      partial.add(name);
    }
    addFiles(files, listed.listing, name, listed.reader, unread, partial);
  }
  return { files, gaps, partial };
}

function newer(
  a: QuotaReading | null,
  b: QuotaReading | null,
): QuotaReading | null {
  if (a === null) return b;
  if (b === null) return a;
  return b.observedAt > a.observedAt ? b : a;
}

function merged(a: SessionTelemetry, b: SessionTelemetry): SessionTelemetry {
  const byModel = new Map(Object.entries(a.byModel));
  for (const [model, tokens] of Object.entries(b.byModel))
    addToModel(byModel, model, tokens);
  return {
    byModel: Object.fromEntries(byModel),
    timed: a.timed.concat(b.timed),
    partial: a.partial || b.partial,
    requests: a.requests + b.requests,
    quota: newer(a.quota, b.quota),
    parentSession: null,
  };
}

/** Every listed file read once, into the session it counts toward: its parent's, when it names one. A file that does not read, or not whole, is counted unread and marks its accounts in `partial`. */
export function readSessions(
  files: ReadonlyMap<string, ListedFile>,
  window: CapacityWindow,
  unread: UnreadLog,
  partial: Set<string>,
): SessionFacts[] {
  const bySession = new Map<string, SessionFacts>();
  for (const [path, file] of files) {
    const reader = file.reader(window);
    const read = forEachLine(path, (line) => reader.line(line));
    if (!read.ok) {
      unread.add("sessionFiles", path, read.failure.reason);
      for (const account of file.accounts) partial.add(account);
      continue;
    }
    const result = reader.result();
    if (result.partial) {
      unread.add("sessionFiles", path, "some of its usage did not read");
      for (const account of file.accounts) partial.add(account);
    }
    const session = result.parentSession ?? file.session;
    const into = bySession.get(session);
    bySession.set(session, {
      session,
      foundUnder: [...new Set([...(into?.foundUnder ?? []), ...file.accounts])],
      telemetry: into === undefined ? result : merged(into.telemetry, result),
    });
  }
  return [...bySession.values()];
}
