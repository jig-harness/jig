/**
 * Repository permissions kept between reads. A comment author's permission
 * on a repository changes rarely, while every read of a busy repository's
 * comments asks it again for the same authors; a kept answer is reused for
 * `PERMISSION_TTL_MS`, so a granted or revoked permission takes effect
 * within that bound. Only a permission GitHub answered is kept: an
 * unreadable answer is asked again on the next read.
 *
 * A kept answer is a fact about the login on the repository, the same
 * whichever account reads it; a read the account may not make is
 * unreadable, so nothing is kept. It is kept under the host, the credential
 * key (`githubCredential`), the repository and the login. That key keeps
 * hosts, tokens, configuration directories and a stored login's active
 * accounts apart, but it cannot name the account a client that picks one
 * per repository sends as: after such a choice changes, an answer the
 * earlier account read is reused until it expires.
 * Entries live beside the forge's conditional-request cache
 * (`ghCacheDir()`), in a directory of their own, owner-only and bounded.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  entryFile,
  type EntryLimit,
  touchFile,
  writeJsonFile,
} from "./gh-cache-storage.ts";
import { ghCacheDir } from "./gh-conditional.ts";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import {
  githubCredential,
  githubHost,
} from "../../../../plugin/shared/outbound/github-credential.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

/** How long a kept permission is reused before it is read again. */
export const PERMISSION_TTL_MS = 15 * 60 * 1000;

/** Where kept permissions are read and written; a value it cannot vouch for is a miss. */
export interface PermissionStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

const ENTRY_VERSION = 1;
const ENTRIES: EntryLimit = { max: 512, keep: 256 };
const SCOPE = "collaborator-permission";

/**
 * The directory of kept permissions, under the forge cache; none when that
 * cache is off. A read opens its own entry alone: each answer carries its
 * own age, and a write prunes the directory to its bound.
 */
export function diskPermissionStore(
  cacheDir: () => string | null = ghCacheDir,
): PermissionStore {
  const dir = () => {
    const root = cacheDir();
    return root === null ? null : join(root, "permissions");
  };
  return {
    get(key) {
      const at = dir();
      if (at === null) return undefined;
      const file = entryFile(at, SCOPE, key);
      try {
        const entry: unknown = JSON.parse(readFileSync(file, "utf8"));
        touchFile(file);
        return entry;
      } catch (error) {
        swallow(error, "a kept permission that does not read is a miss");
        return undefined;
      }
    },
    set(key, value) {
      const at = dir();
      if (at !== null)
        writeJsonFile(at, entryFile(at, SCOPE, key), value, ENTRIES);
    },
  };
}

/** A kept permission and the moment it stops being reused. */
export interface KeptPermission {
  permission: string;
  expiresAt: number;
}

/** What a read of `repo`'s permissions reuses and keeps, under the credential `env` names. */
export interface PermissionReuse {
  /** The fresh permission kept for `login`; `undefined` when none is. */
  kept(login: string): KeptPermission | undefined;
  /** Keep a permission GitHub answered for `login`. */
  keep(login: string, permission: string): void;
}

/**
 * Reuse for one repository. Nothing is kept when `store` is `null` or the
 * repository is not named (a `{owner}/{repo}` placeholder the client
 * resolves). The credential is read from `env` once, at the first use.
 */
export function permissionReuse(
  repo: string,
  store: PermissionStore | null,
  env: () => Record<string, string | undefined>,
): PermissionReuse {
  const active = /^[^/{}\s]+\/[^/{}\s]+$/.test(repo) ? store : null;
  let credential: string | null = null;
  const key = (login: string) => {
    if (credential === null) {
      const named = env();
      credential = `${githubHost(named)}\n${githubCredential(named)}`;
    }
    return [credential, repo.toLowerCase(), login.toLowerCase()].join("\n");
  };
  return {
    kept: (login) =>
      active === null ? undefined : keptPermission(active, key(login)),
    keep(login, permission) {
      if (active !== null) keepPermission(active, key(login), permission);
    },
  };
}

/** The kept permission under `key` while it is fresh; `undefined` otherwise. */
function keptPermission(
  store: PermissionStore,
  key: string,
): KeptPermission | undefined {
  const entry = store.get(key);
  if (!isRecord(entry) || entry.v !== ENTRY_VERSION || entry.key !== key)
    return undefined;
  const { permission, at } = entry;
  if (typeof permission !== "string" || !fresh(at)) return undefined;
  return { permission, expiresAt: at + PERMISSION_TTL_MS };
}

/** Whether a kept answer written at `at` is younger than its bound. */
function fresh(at: unknown): at is number {
  if (typeof at !== "number") return false;
  const age = currentMs() - at;
  return age >= 0 && age < PERMISSION_TTL_MS;
}

/** Keep a permission GitHub answered under `key`. */
function keepPermission(
  store: PermissionStore,
  key: string,
  permission: string,
): void {
  store.set(key, { v: ENTRY_VERSION, key, permission, at: currentMs() });
}
