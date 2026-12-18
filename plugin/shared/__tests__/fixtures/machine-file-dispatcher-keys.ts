/** The machine-file fixture that sets every dispatcher key, with a search path valid on this platform. */
import { readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

export const DISPATCHER_KEYS_FILE = join(
  import.meta.dir,
  "machine-file-dispatcher-keys.yaml",
);

/** The search path the fixture's `process.path` takes. */
export const FIXTURE_SEARCH_PATH = [
  resolve("/usr/local/bin"),
  resolve("/usr/bin"),
].join(delimiter);

/** The fixture's text; `older` names the outbound share by its older key, `tracker_share`. */
export function dispatcherKeysText(older = false): string {
  const text = readFileSync(DISPATCHER_KEYS_FILE, "utf8").replace(
    "@SEARCH_PATH@",
    // The placeholder sits in a double-quoted YAML scalar, where a Windows
    // path's backslashes would read as escapes.
    () => JSON.stringify(FIXTURE_SEARCH_PATH).slice(1, -1),
  );
  return older
    ? text.replace("outbound_share: 0.5", "tracker_share: 0.5")
    : text;
}
