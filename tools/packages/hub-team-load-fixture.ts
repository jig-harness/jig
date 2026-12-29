import { join } from "node:path";
import { SMALL } from "./hub-team-load/profile.ts";

export const FAULT_PRELOAD = join(
  import.meta.dirname,
  "hub-team-load/hub-faults-preload.ts",
);
export const ONE = { ...SMALL, hosts: 1, repositories: 2, issuesEach: 1 };
