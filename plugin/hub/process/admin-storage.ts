import { join } from "node:path";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { configuredHubUid, runningUid } from "./account.ts";
import { DATABASE_FILE } from "./backup.ts";
import {
  checkPrivate,
  defaultSettingsPath,
  type HubSettings,
  readHubSettings,
} from "./settings.ts";
import { type HubSqlite, openHubSqlite } from "./sqlite.ts";

/** Local administration uses the serving account and its private database. */
export function openHubAdmin(
  settingsPath: string | undefined,
): Outcome<{ sqlite: HubSqlite; settings: HubSettings; database: string }> {
  const settings = readHubSettings(settingsPath ?? defaultSettingsPath());
  if (!settings.ok) return settings;
  const account = configuredHubUid(settings.value);
  if (!account.ok) return account;
  const uid = runningUid();
  if (uid !== account.value)
    return failed(
      "wrong-user",
      `this command runs as the configured hub user (${settings.value.user})`,
    );
  const kept = checkPrivate(settings.value, { uid });
  if (!kept.ok) return kept;
  const database = join(settings.value.database, DATABASE_FILE);
  const opened = openHubSqlite(database);
  return opened.ok
    ? ok({ sqlite: opened.value, settings: settings.value, database })
    : opened;
}
