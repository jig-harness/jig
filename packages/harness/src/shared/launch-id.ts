/** The ID of one `jig run`, as its launch proof and a drive's stored state hold it: a random UUID. */
export const LAUNCH_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const isLaunchId = (value: unknown): value is string =>
  typeof value === "string" && LAUNCH_ID.test(value);
