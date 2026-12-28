// The parts of a Hub that the tests of a failed flush start and ask.
import { join } from "node:path";

export const VIEWERS = ["front:first", "front:second"] as const;
/** Another one, whose grant meets the write error in the database. */
export const NEW = "front:new";

/** What a power cut leaves, and what the Hub had acknowledged by then. */
export interface Cut {
  /** Each file by its name, in base64. */
  readonly files: Readonly<Record<string, string>>;
  /** The files whose note describes them as they are. */
  readonly noted: readonly string[];
  readonly acknowledged: Readonly<Record<string, number>>;
  /** Nobody wrote again what the failed flush lost, as in a Hub that does not
   * know of it. */
  readonly neverWrittenAgain: boolean;
  /** Only some of the pages that SQLite moves into the database arrived. */
  readonly folding?: boolean;
}

export interface Cuts {
  readonly cuts: readonly Cut[];
  /** Whether anything moved into the database while its log was on no disk. */
  readonly foldedLost: boolean;
}

export type Outcome =
  | { readonly started: Readonly<Record<string, number>> }
  | { readonly refused: string; readonly message: string };

/** Loads the Hub's modules only now, so a caller can put a broken disk under
 * them first. */
export async function nextStart(
  directory: string,
  copied: boolean,
  onLog: (input: unknown) => void = () => undefined,
) {
  const { createSystemClock } = await import(
    "../../../packages/hub/src/adapters/system-clock.ts"
  );
  const { databaseOf } = await import(
    "../../../packages/hub/src/storage/database.ts"
  );
  const { connectRecovery } = await import(
    "../../../packages/hub/src/program/recovery.ts"
  );
  const { noteFile, stamp } = await import(
    "../../../packages/hub/src/recovery-log/sqlite-place.ts"
  );
  const {
    createSqliteRecoveryCopy,
    createSqliteRecoveryLog,
    rebuildSqliteRecoveryLog,
  } = await import("../../../packages/hub/src/recovery-log/sqlite.ts");
  const { FixtureRequestError } = await import("./fixture.ts");
  const { readFileSync, rmSync } = await import("node:fs");
  const logPath = join(directory, "log.sqlite");
  const copyPath = join(directory, "copy.sqlite");
  const storage = {
    databasePath: join(directory, "hub.sqlite"),
    instance: {
      instanceId: "hub",
      generation: 1,
      manifestDigest: "a".repeat(64),
    },
    registrySources: [],
    pickupLabels: [],
    repositories: [],
    sourceInstanceClaimKeys: false,
    spendCaps: new Map(),
  };
  const clock = createSystemClock();
  const logger = { log: onLog };
  return {
    /** Whether the note beside a file describes it as it is. */
    isNoted: (path: string) =>
      readFileSync(noteFile(path), "utf8").trim() === `changed ${stamp(path)}`,
    async provision() {
      await databaseOf(storage).provision();
      createSqliteRecoveryLog(logPath, "hub");
      if (copied) createSqliteRecoveryCopy(logPath, copyPath);
    },
    /** The steps that the refusal names: move the log away and rebuild it. */
    async rebuildLog() {
      for (const suffix of ["", "-wal", "-shm", "-note"])
        rmSync(logPath + suffix, { force: true });
      const rebuilt = await rebuildSqliteRecoveryLog(logPath, copyPath, "hub");
      if (!rebuilt.ok) throw new FixtureRequestError(rebuilt.code);
    },
    /** The steps that the refusal of a damaged copy names: move the copy away
     * and make a new one, as `provision` does. */
    remakeCopy() {
      for (const suffix of ["", "-wal", "-shm", "-note"])
        rmSync(copyPath + suffix, { force: true });
      createSqliteRecoveryCopy(logPath, copyPath);
    },
    async start(reason: "reconcile" | "restore" = "reconcile") {
      const started = await connectRecovery(
        { logPath, ...(copied ? { copyPath } : {}) },
        storage,
        clock,
        logger,
        reason,
      );
      const { authority } = started;
      return {
        async grant(principalId: string, repositories = ["sample/work"]) {
          const granted = await authority.grantViewer(
            {
              principalId,
              principalKind: "human",
              fleetScope: "none",
              expiresAtMs: clock.wallMs() + 86_400_000,
              capabilities: ["work.read"],
              repositories,
            },
            "admin",
          );
          if (!granted.ok) throw new FixtureRequestError(granted.code);
          return granted.viewer.grantRevision;
        },
        revision: (principalId: string) =>
          authority.findViewer(principalId)?.grantRevision ?? 0,
        [Symbol.asyncDispose]: () => started[Symbol.asyncDispose](),
      };
    },
  };
}

/** Run one recovery start (`reconcile` or `restore`) and write `outcome.json`. */
export async function reportOutcome(
  hub: Awaited<ReturnType<typeof nextStart>>,
  directory: string,
  logged: readonly unknown[],
  reason: "reconcile" | "restore",
): Promise<void> {
  const { writeFileSync } = await import("node:fs");
  const outcome: Outcome = await hub.start(reason).then(
    async (started) => {
      await using _ = started;
      return {
        started: Object.fromEntries(
          VIEWERS.map((viewer) => [viewer, started.revision(viewer)]),
        ),
      };
    },
    (error: { code?: string; message?: string }) => ({
      refused: `${error.code}`,
      message: `${error.message} ${JSON.stringify(logged)}`,
    }),
  );
  writeFileSync(join(directory, "outcome.json"), JSON.stringify(outcome));
}

/** Run one of the non-cutting recovery commands (`start`, `remake-copy`,
 * `restore`, `rebuild-and-restore`). */
export async function runStartCommand(
  hub: Awaited<ReturnType<typeof nextStart>>,
  command: string | undefined,
  directory: string,
  logged: readonly unknown[],
): Promise<void> {
  if (command === "remake-copy") {
    hub.remakeCopy();
    await reportOutcome(hub, directory, logged, "reconcile");
  } else if (command === "start") {
    await reportOutcome(hub, directory, logged, "reconcile");
  } else {
    if (command === "rebuild-and-restore") await hub.rebuildLog();
    await reportOutcome(hub, directory, logged, "restore");
  }
}
