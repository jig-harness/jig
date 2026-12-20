// Scope: the states of the tracker items whose keys standard input lists, for a
// CI job that checks out this repository and installs no harness
// (modules/M4-docs-governance/templates/deferral-liveness.yml). It only reads,
// so it needs no proof that anything is unmanaged.
import { runEntry } from "../../../../../plugin/shared/pickup/cli.ts";
import { main } from "./tracker.ts";

/** This file's path, which the suite runs as a CI job does. */
export const ENTRY = import.meta.path;

if (import.meta.main) runEntry(() => main(["issue-states"]));
