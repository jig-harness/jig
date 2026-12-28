// Scope: read the shipped model profiles with the optional installation overlay.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../../../plugin/shared/errors.ts";
import { errorName } from "../refusal.ts";
import { readProfiles } from "./catalog.ts";
import shipped from "./catalog.yaml" with { type: "text" };

export const shippedFile = {
  text: shipped as unknown as string,
  path: "the shipped profiles",
};

export function installedProfiles(
  home: string,
): ReturnType<typeof readProfiles> {
  const path = join(home, "models.yaml");
  try {
    let own: string | undefined;
    try {
      own = readFileSync(path, "utf8");
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }
    return readProfiles(
      shippedFile,
      own === undefined ? undefined : { path, text: own },
    );
  } catch (error) {
    return {
      ok: false,
      failure: {
        code: "invalid-profiles",
        reason: `${path} cannot be read (${errorName(error)})`,
      },
    };
  }
}
