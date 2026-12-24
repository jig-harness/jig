export const HUB_SCHEMA_VERSION = 12;
export const HUB_APPLICATION_ID = 0x4a485542; // JHUB
// A backup names another application in its SQLite header, so no Hub opens it
// as a live database before the restore command has accepted it.
export const BACKUP_APPLICATION_ID = 0x4a48424b; // JHBK
