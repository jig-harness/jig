// What a personal write asks of the page that it runs in.
import type { StorageLike } from "./credential-vault.ts";
import { isPhone, type PageAddress } from "./device.ts";

export interface PageConditions {
  readonly address: () => PageAddress;
  readonly phone: () => boolean;
  readonly present: () => boolean;
  readonly locks: LockManager | undefined;
  readonly storage?: StorageLike | undefined;
}

function pageStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch (error) {
    void error;
    return undefined;
  }
}

export const thisPage: PageConditions = {
  address: () => location,
  phone: isPhone,
  present: () => navigator.onLine && document.visibilityState === "visible",
  locks: globalThis.navigator?.locks,
  storage: pageStorage(),
};
