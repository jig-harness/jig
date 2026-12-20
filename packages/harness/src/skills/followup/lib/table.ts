// Scope: the scripts of the followup skill, by the name a skill text calls them.
import { type Scripts, given } from "../../script.ts";

export const FOLLOWUP: Scripts = {
  followup: async () => given((await import("../followup.ts")).main),
  marker: async () => given((await import("../marker.ts")).main),
};
