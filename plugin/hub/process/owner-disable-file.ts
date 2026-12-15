import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { dropped } from "../../shared/dropped.ts";
import { errnoCode } from "../../shared/errors.ts";
import { tryFileLockSync } from "../../shared/file-lock.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { asObject, HOST_ID, repoSlug } from "../core/host-wire.ts";
import { canReplaceOwnerDisable } from "../core/owner-disables.ts";
import type { OwnerDisable } from "../core/owner-operations.ts";
import type { DisableRecordPort } from "../core/ports.ts";
import { CONTAINER_SETTINGS } from "./settings.ts";

/** Mount only the disable directory read-only so atomic replacements are visible in the image. */
export const CONTAINER_DISABLE_PARENT = "/run/jig-hub/owner-records";
export const CONTAINER_DISABLE_ENV = "JIG_HUB_DISABLE_FILE";

export function ownerDisablePath(settingsPath: string): string {
  return (
    (settingsPath === CONTAINER_SETTINGS
      ? process.env[CONTAINER_DISABLE_ENV]
      : undefined) ?? join(`${settingsPath}.owner-records`, "disables.json")
  );
}

/** The host creates the mount before the container runtime can make it as root. */
export function prepareOwnerDirectory(
  path: string,
): Outcome<void, "unavailable"> {
  const parent = dirname(path);
  const ready = attempt("unavailable", `cannot prepare ${parent}`, () => {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    return lstatSync(parent);
  });
  if (!ready.ok) return ready;
  const entry = ready.value;
  if (
    !entry.isDirectory() ||
    (entry.mode & 0o077) !== 0 ||
    (process.getuid !== undefined && entry.uid !== process.getuid())
  )
    return failed(
      "unavailable",
      `${parent} must be a private directory owned by the hub user`,
    );
  return ok(undefined);
}

function decode(raw: unknown): OwnerDisable[] | null {
  const file = asObject(raw);
  if (file?.version !== 1 || !Array.isArray(file.records)) return null;
  const records = new Map<string, OwnerDisable>();
  for (const rawRecord of file.records) {
    const record = decodeDisable(rawRecord);
    if (record === null || records.has(record.repository)) return null;
    records.set(record.repository, record);
  }
  return [...records.values()];
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decodeDisable(value: unknown): OwnerDisable | null {
  const record = asObject(value);
  if (record === null) return null;
  const {
    repository,
    generation,
    disabledUntil,
    designatedHost,
    proofExpiresAt,
    undoStarted,
  } = record;
  if (
    typeof repository !== "string" ||
    repoSlug(repository) !== repository ||
    !nonnegativeInteger(generation) ||
    generation === 0 ||
    (disabledUntil !== null && !nonnegativeInteger(disabledUntil)) ||
    (undoStarted !== undefined &&
      (undoStarted !== true || disabledUntil === null))
  )
    return null;
  const fence = undoStarted === true ? { undoStarted: true as const } : {};
  if (designatedHost === undefined)
    return proofExpiresAt === undefined
      ? { repository, generation, disabledUntil, ...fence }
      : null;
  if (
    disabledUntil === null ||
    typeof designatedHost !== "string" ||
    !HOST_ID.test(designatedHost) ||
    !nonnegativeInteger(proofExpiresAt) ||
    proofExpiresAt <= disabledUntil
  )
    return null;
  return {
    repository,
    generation,
    disabledUntil,
    designatedHost,
    proofExpiresAt,
    ...fence,
  };
}

function read(path: string): Outcome<OwnerDisable[]> {
  const stat = attempt(
    "unavailable",
    `cannot read the owner disable file ${path}`,
    () => lstatSync(path),
  );
  if (!stat.ok)
    return errnoCode(stat.failure.cause) === "ENOENT" ? ok([]) : stat;
  if (
    !stat.value.isFile() ||
    (stat.value.mode & 0o077) !== 0 ||
    (process.getuid !== undefined && stat.value.uid !== process.getuid())
  )
    return failed(
      "unavailable",
      `the owner disable file ${path} must be a private regular file owned by the hub user`,
    );
  const parsed = attempt(
    "unavailable",
    `cannot read the owner disable file ${path}`,
    (): unknown => JSON.parse(readFileSync(path, "utf8")),
  );
  if (!parsed.ok) return parsed;
  const records = decode(parsed.value);
  return records === null
    ? failed("unavailable", `the owner disable file ${path} is invalid`)
    : ok(records);
}

function replace(
  path: string,
  records: readonly OwnerDisable[],
): Outcome<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const saved = attempt(
    "unavailable",
    `cannot save the owner disable file ${path}`,
    () => {
      const file = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(file, JSON.stringify({ version: 1, records }));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, path);
      const directory = openSync(dirname(path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    },
  );
  if (!saved.ok) {
    const cleaned = attempt(
      "unavailable",
      "cannot remove an incomplete owner disable file",
      () => rmSync(temporary, { force: true }),
    );
    if (!cleaned.ok)
      dropped(
        cleaned.failure,
        "the owner disable write's original failure is preserved",
      );
  }
  return saved;
}

/** The durable marker excludes its file and exact directory from the SQLite backup. */
export function disableRecordFile(path: string): DisableRecordPort {
  return {
    async read(context) {
      return context.signal.aborted
        ? failed("aborted", "the unit stopped before reading owner disables")
        : read(path);
    },
    async write(context, record) {
      if (context.signal.aborted)
        return failed(
          "aborted",
          "the unit stopped before writing the owner disable",
        );
      const directory = prepareOwnerDirectory(path);
      if (!directory.ok) return directory;
      const written = attempt(
        "unavailable",
        "cannot lock the owner disable file",
        () =>
          tryFileLockSync(
            path,
            () => {
              const current = read(path);
              if (!current.ok) return current;
              const previous = current.value.find(
                (row) => row.repository === record.repository,
              );
              if (!canReplaceOwnerDisable(previous, record))
                return failed(
                  "refused",
                  "the owner disable record did not advance",
                );
              return replace(path, [
                ...current.value.filter(
                  (row) => row.repository !== record.repository,
                ),
                record,
              ]);
            },
            { root: dirname(path), name: "owner-disable-file" },
          ),
      );
      if (!written.ok) return written;
      return (
        written.value?.value ??
        failed("busy", "another command is writing owner disables")
      );
    },
  };
}
