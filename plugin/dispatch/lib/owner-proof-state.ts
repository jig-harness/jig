/** The designated host remembers which release proofs it can still use offline. */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DRAIN_MS } from "../../hub/core/claim-operations.ts";
import { asObject, repoSlug } from "../../hub/core/host-wire.ts";
import {
  OWNER_EPOCH,
  type OwnerReleaseProof,
} from "../../hub/core/owner-proof.ts";
import {
  readHubCredentials,
  type HubCredentials,
} from "../../hub/host/credentials.ts";
import { readOwnerReleaseProof } from "../../hub/host/owner-release-proof.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import { tryFileLockSync } from "../../shared/file-lock.ts";
import { log } from "../../shared/log.ts";
import { thisHost } from "../../shared/liveness.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";

interface ProofState {
  epoch: string;
  revoked: Record<string, number>;
}

const MAX_BYTES = 1_048_576;
const privateOwner = (uid: number, mode: number) =>
  (mode & 0o077) === 0 &&
  (process.getuid === undefined || process.getuid() === uid);

function parse(value: unknown): ProofState | null {
  const saved = asObject(value);
  if (typeof saved?.epoch !== "string" || !OWNER_EPOCH.test(saved.epoch))
    return null;
  const revoked = asObject(saved.revoked);
  if (revoked === null) return null;
  const entries = Object.entries(revoked);
  if (
    entries.some(
      ([repo, generation]) =>
        repoSlug(repo) !== repo ||
        typeof generation !== "number" ||
        !Number.isSafeInteger(generation) ||
        generation < 1,
    )
  )
    return null;
  return {
    epoch: saved.epoch,
    revoked: Object.fromEntries(entries) as Record<string, number>,
  };
}

function read(file: string): Outcome<ProofState | null> {
  const opened = attempt(
    "unreadable",
    "cannot open the host's owner proof state",
    () =>
      openSync(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ),
  );
  if (!opened.ok)
    return errnoCode(opened.failure.cause) === "ENOENT" ? ok(null) : opened;
  const checked = attempt(
    "unreadable",
    "cannot read the host's owner proof state",
    (): Outcome<ProofState> => {
      try {
        const info = fstatSync(opened.value);
        if (
          !info.isFile() ||
          !privateOwner(info.uid, info.mode) ||
          info.size > MAX_BYTES
        )
          return failed(
            "invalid",
            "owner proof state must be a private regular file",
          );
        const state = parse(JSON.parse(readFileSync(opened.value, "utf8")));
        return state === null
          ? failed("invalid", "invalid owner proof state")
          : ok(state);
      } finally {
        closeSync(opened.value);
      }
    },
  );
  return checked.ok ? checked.value : checked;
}

function save(file: string, value: ProofState): void {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    const dir = openSync(dirname(file), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch (error) {
      swallow(error, "could not remove the owner proof state's temporary file");
    }
  }
}

function update(
  file: string,
  change: (previous: ProofState | null) => ProofState,
): Outcome<ProofState> {
  const root = dirname(file);
  const kept = attempt(
    "unavailable",
    "cannot save the host's owner proof state",
    () => {
      mkdirSync(root, { mode: 0o700, recursive: true });
      const dir = lstatSync(root);
      if (!dir.isDirectory() || !privateOwner(dir.uid, dir.mode))
        return failed(
          "unavailable",
          "the owner proof state directory is not private",
        );
      const locked = tryFileLockSync(
        file,
        () => {
          const old = read(file);
          if (!old.ok) return old;
          const state = change(old.value);
          if (state !== old.value) save(file, state);
          return ok(state);
        },
        { root, name: "owner-proof" },
      );
      return locked === null
        ? failed("busy", "another tick is updating owner proof state")
        : locked.value;
    },
  );
  return kept.ok ? kept.value : kept;
}

function newState(): ProofState {
  return { epoch: randomBytes(16).toString("hex"), revoked: {} };
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function binds(
  proof: OwnerReleaseProof,
  credentials: HubCredentials,
  repository: string,
): boolean {
  const now = currentMs();
  // Leave a drain margin for differences between the host and hub clocks.
  return (
    proof.host === credentials.host &&
    proof.fingerprint === credentials.fingerprint &&
    proof.machineId === thisHost().hostId &&
    proof.repository === repository &&
    credentials.expiresAt > now &&
    proof.expiresAt > now + DRAIN_MS &&
    proof.credentialHash === hash(credentials.credential) &&
    proof.watchHash === hash(credentials.watchCredential)
  );
}

export function ownerProofState(root: string, enrollment: HubCredentials) {
  const key = hash(`${enrollment.fingerprint}/${enrollment.host}`);
  const path = join(root, "hub", "owner-proofs", `${key}.json`);
  const parsed = new Map<string, OwnerReleaseProof | null>();
  return {
    initialize(): string | undefined {
      const saved = update(path, (state) => state ?? newState());
      if (!saved.ok)
        log.warn("offline owner proof state could not be initialized", {
          reason: saved.failure.reason,
        });
      return saved.ok ? saved.value.epoch : undefined;
    },
    revoke(repository: string, generation: number): boolean {
      const saved = update(path, (old) => {
        const state = old ?? newState();
        const through = Math.max(state.revoked[repository] ?? 0, generation);
        return {
          ...state,
          revoked: { ...state.revoked, [repository]: through },
        };
      });
      if (!saved.ok)
        log.warn(
          "the release proof could not be revoked before acknowledging undo",
          { reason: saved.failure.reason },
        );
      return saved.ok;
    },
    allows(repository: string, token: string): boolean {
      if (!parsed.has(token))
        parsed.set(token, readOwnerReleaseProof(token, enrollment.fingerprint));
      const proof = parsed.get(token);
      if (!proof) return false;
      const credentials = readHubCredentials(
        join(root, "hub", "credentials.json"),
      );
      if (
        !credentials.ok ||
        credentials.value === null ||
        credentials.value.url !== enrollment.url ||
        !binds(proof, credentials.value, repository)
      )
        return false;
      const state = read(path);
      if (!state.ok)
        log.warn(
          "offline ownership is suspended because the owner proof state could not be read",
          { reason: state.failure.reason },
        );
      return (
        state.ok &&
        state.value?.epoch === proof.epoch &&
        (state.value.revoked[repository] ?? 0) < proof.generation
      );
    },
  };
}
