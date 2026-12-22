// Scope: the in-memory registry keeps the same contract as the adapters that
// reach a real one, so a test over it proves what it would prove over them.
import { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import { LOCATION, manualClock } from "./fixtures.ts";
import { gitRefStoreContract } from "./ref-store-contract.ts";

gitRefStoreContract("the in-memory registry", async (options) => {
  const store = new MemoryGitRefStore();
  if (!options.protected)
    store.setProtection(LOCATION.branch, {
      nonFastForwardBlocked: false,
      deletionBlocked: false,
    });
  return { store, location: LOCATION, nowMs: manualClock().nowMs };
});
