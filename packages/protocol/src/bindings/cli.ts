// Scope: the cli audience binding as a reader imports it: its generated
// routes and the runtime that writes and reads them, nothing else.
export * from "../../generated/contract/bindings/cli.ts";
export * from "../contract/binding-runtime.ts";
export * from "../contract/viewer-wire.ts";
import type { WatchRecord } from "../../generated/contract/types.ts";
import { Check } from "../../generated/contract/validators/viewer/watchRecord.js";

export const isWatchRecord = (value: unknown): value is WatchRecord =>
  Check(value);
