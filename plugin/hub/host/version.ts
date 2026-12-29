/** Compatibility metadata carried in the plugin's changelog-derived record. */
import { readFileSync } from "node:fs";
import { isMapping } from "../../shared/config-layers.ts";
import { Defect } from "../../shared/outcome.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import { parseMs } from "../../shared/time.ts";

export function hubVersion(): { version: string; releaseAt: number } {
  const version = pluginVersion();
  const record: unknown = JSON.parse(
    readFileSync(
      new URL("../../consumer-actions.json", import.meta.url),
      "utf8",
    ),
  );
  const release = isMapping(record) ? record.latestRelease : null;
  if (
    version === null ||
    !isMapping(release) ||
    release.version !== version ||
    typeof release.date !== "string"
  )
    throw new Defect("this Jig copy has no matching release date");
  const releaseAt = parseMs(`${release.date}T00:00:00Z`);
  if (!Number.isFinite(releaseAt))
    throw new Defect("this Jig copy has an invalid release date");
  return { version, releaseAt };
}
