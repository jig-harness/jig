// Scope: the storage operations the intake calls, typed so that either Hub
// storage fits: one decides at once, the recovered one after its recovery log
// has answered. Callers await both.
import type { HubStorage } from "../storage/index.ts";

type Awaitable<Operation> = Operation extends (
  ...input: infer Input
) => infer Output
  ? (...input: Input) => Output | Promise<Output>
  : never;

export type StoragePort<Names extends keyof HubStorage> = {
  readonly [Name in Names]: Awaitable<HubStorage[Name]>;
};
