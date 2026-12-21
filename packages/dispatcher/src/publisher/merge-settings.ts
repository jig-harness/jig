import { isAbsolute, resolve } from "node:path";
import {
  fail,
  type OwnerFiles,
  ownerFiles,
  SettingsProblem,
} from "./owner-files.ts";

export interface MergeSettings {
  readonly identity: "app" | "publisher";
  /** For each owner of the publisher's repositories, the file with the token
   * that merges there and nowhere else: the merge App's for that owner's
   * installation, or with identity `publisher` the only owner's publisher
   * token. */
  readonly tokenFiles: OwnerFiles;
  readonly dashboardOrigin: string;
  readonly browserState: string;
  readonly frontSecretFile: string;
}

/** The merge token file of each owner, given their `publisher` files. */
function mergeFiles(
  identity: MergeSettings["identity"],
  named: { readonly tokenFile: unknown; readonly tokenFiles: unknown },
  publisher: OwnerFiles,
): OwnerFiles {
  const owners = Object.keys(publisher);
  if (identity === "publisher") {
    if (named.tokenFile !== undefined || named.tokenFiles !== undefined)
      throw new SettingsProblem(
        "A separate token file is required only for the merge App",
      );
    if (owners.length !== 1)
      return fail(
        `merge.identity: publisher serves one owner, not ${owners.join(" and ")}`,
      );
    return publisher;
  }
  const files = ownerFiles(named, owners, "merge.");
  const publishing = Object.values(publisher).map((file) => resolve(file));
  const reused = owners.find((owner) =>
    publishing.includes(resolve(files[owner] ?? "")),
  );
  if (reused !== undefined)
    return fail(
      `merge.tokenFiles: ${reused} has the token file of a publisher`,
    );
  return files;
}

export function mergeSettings(
  value: unknown,
  publisher: OwnerFiles,
): MergeSettings | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new SettingsProblem("The merge settings must be an object");
  const {
    identity = "app",
    tokenFile,
    tokenFiles,
    dashboardOrigin,
    browserState,
    frontSecretFile,
    ...unknown
  } = value as Record<string, unknown>;
  if (
    Object.keys(unknown).length ||
    (identity !== "app" && identity !== "publisher") ||
    typeof dashboardOrigin !== "string" ||
    typeof browserState !== "string" ||
    !isAbsolute(browserState) ||
    typeof frontSecretFile !== "string" ||
    !isAbsolute(frontSecretFile)
  )
    throw new SettingsProblem(
      "The merge settings need an identity, an origin and private state paths",
    );
  const files = mergeFiles(identity, { tokenFile, tokenFiles }, publisher);
  const origin = URL.parse(dashboardOrigin);
  if (origin?.protocol !== "https:" || origin.href !== `${origin.origin}/`)
    throw new SettingsProblem(
      "The merge settings need an HTTPS dashboard origin",
    );
  return {
    identity,
    dashboardOrigin: origin.origin,
    browserState,
    frontSecretFile,
    tokenFiles: files,
  };
}
