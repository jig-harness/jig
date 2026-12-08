/**
 * Repository permissions kept between reads. A comment author's permission
 * on a repository changes rarely, while every read of a busy repository's
 * comments asks it again for the same authors; a kept answer is reused for
 * `PERMISSION_TTL_MS`, so a granted or revoked permission takes effect
 * within that bound. Only a permission GitHub answered is kept: an
 * unreadable answer is asked again on the next read.
 *
 * An answer is kept under the credential that read it, the repository and
 * the login, so it never reaches another credential or another repository.
 * Entries live beside the forge's conditional-request cache
 * (`ghCacheDir()`), in a directory of their own, owner-only and bounded.
 */
import { join } from "node:path";
import {
  entryFile,
  type EntryLimit,
  readJsonFile,
  touchFile,
  writeJsonFile,
} from "./gh-cache-storage.ts";
import { ghCacheDir } from "./gh-conditional.ts";
import { githubCredential } from "./outbound/github-credential.ts";
import { currentMs } from "./time.ts";

/** How long a kept permission is reused before it is read again. */
export const PERMISSION_TTL_MS = 15 * 60 * 1000;

/** Where kept permissions are read and written; a value it cannot vouch for is a miss. */
export interface PermissionStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

const ENTRY_VERSION = 1;
const ENTRIES: EntryLimit = { max: 2048, keep: 1024 };
const SCOPE = "collaborator-permission";

/** The directory of kept permissions, under the forge cache; none when that cache is off. */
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
      const entry = readJsonFile(file);
      if (entry !== null) touchFile(file);
      return entry ?? undefined;
    },
    set(key, value) {
      const at = dir();
      if (at !== null)
        writeJsonFile(at, entryFile(at, SCOPE, key), value, ENTRIES);
    },
  };
}

/** Whether answers about `repo` can be kept: the repository is named, not a `{owner}/{repo}` placeholder the client resolves. */
export function keepsPermissionsOf(repo: string): boolean {
  return /^[^/{}\s]+\/[^/{}\s]+$/.test(repo);
}

/** The credential key answers read with `env` are kept under (`outbound/github-credential.ts`). */
export function permissionCredential(
  env: Record<string, string | undefined>,
): string {
  return githubCredential(env);
}

/** The key of `login`'s permission on `repo` as read with `credential`. */
export function permissionKey(
  repo: string,
  login: string,
  credential: string,
): string {
  return [credential, repo.toLowerCase(), login.toLowerCase()].join("\n");
}

/** The kept permission under `key` while it is fresh; `undefined` otherwise. */
export function keptPermission(
  store: PermissionStore,
  key: string,
): string | undefined {
  const entry = store.get(key);
  if (typeof entry !== "object" || entry === null) return undefined;
  const { v, key: kept, permission, at } = entry as Record<string, unknown>;
  if (
    v !== ENTRY_VERSION ||
    kept !== key ||
    typeof permission !== "string" ||
    typeof at !== "number" ||
    !Number.isFinite(at)
  )
    return undefined;
  const age = currentMs() - at;
  return age >= 0 && age < PERMISSION_TTL_MS ? permission : undefined;
}

/** Keep a permission GitHub answered under `key`. */
export function keepPermission(
  store: PermissionStore,
  key: string,
  permission: string,
): void {
  store.set(key, { v: ENTRY_VERSION, key, permission, at: currentMs() });
}
