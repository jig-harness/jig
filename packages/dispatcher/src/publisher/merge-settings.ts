import { isAbsolute } from "node:path";
export class SettingsProblem extends Error {
  override name = "SettingsProblem";
}

export interface MergeSettings {
  readonly identity: "app" | "publisher";
  readonly tokenFile?: string;
  readonly dashboardOrigin: string;
  readonly browserState: string;
  readonly frontSecretFile: string;
}

export function mergeSettings(value: unknown): MergeSettings | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new SettingsProblem("The merge settings must be an object");
  const {
    identity = "app",
    tokenFile,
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
  if (
    identity === "app"
      ? typeof tokenFile !== "string" || !isAbsolute(tokenFile)
      : tokenFile !== undefined
  )
    throw new SettingsProblem(
      "A separate token file is required only for the merge App",
    );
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
    ...(typeof tokenFile === "string" ? { tokenFile } : {}),
  };
}
