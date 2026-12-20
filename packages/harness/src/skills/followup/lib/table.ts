// Scope: the scripts of the followup skill, by the name a skill text calls them.
import { type Scripts, taking } from "../../script.ts";

export const FOLLOWUP: Scripts = {
  followup: async () => taking((await import("../followup.ts")).main),
  marker: async () => taking((await import("../marker.ts")).main),
};
