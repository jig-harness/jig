/**
 * `jig worker` as a command of the `jig` CLI: it runs and exits, with no
 * background service to install (`runtime/component.ts`, `CommandComponent`).
 */
import type { CommandComponent } from "../runtime/component.ts";
import { type WorkerArguments, workerCommand, workerMain } from "./cli.ts";

export const workerComponent: CommandComponent<WorkerArguments> = {
  name: "worker",
  command: workerCommand,
  main: (args) => workerMain(args),
};
