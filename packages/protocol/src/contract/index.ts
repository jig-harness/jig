// Scope: the hosted hub contract's declarations in one list: the schema
// documents in the order their files are written, and the operation
// registry. The generator and the contract check read this module only.
import { common } from "./definitions/common.ts";
import { effects } from "./definitions/effects.ts";
import { host } from "./definitions/host.ts";
import { identity } from "./definitions/identity.ts";
import { sources } from "./definitions/sources.ts";
import { viewer } from "./definitions/viewer.ts";
import { worker } from "./definitions/worker.ts";
import type { ContractDocument } from "./portable.ts";

export type { ContractDocument } from "./portable.ts";
export type {
  OperationEntry,
  Registry,
  SharedFrame,
} from "./registry/entry.ts";
export { registry } from "./registry/index.ts";

/** The Draft 2020-12 dialect every generated schema declares. */
export const SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

export const DOCUMENTS: readonly ContractDocument[] = [
  common,
  identity,
  sources,
  viewer,
  host,
  worker,
  effects,
];
