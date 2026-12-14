/**
 * `jig hub` as a component of the `jig` command: its own command
 * (`jig hub`, `jig hub serve`), its resident job and the lifecycle verbs'
 * install, uninstall, status, doctor and receipts
 * ([design/control-plane.md § Where it lives](../../design/control-plane.md#where-it-lives)).
 *
 * Its opt-in is the hub's settings file and an install run as the hub's
 * own OS user, so a bare `jig install` or `jig run` never includes it;
 * `jig install hub` names it; its job is the machine's, so only
 * `jig uninstall --machine` removes it. `jig hub` alone prints its help. The host
 * protocol's verbs join `hubCommand`'s `or(…)` as they are built.
 *
 * The command lives outside `core/`: it uses the command-line library,
 * and the core stays free of anything bound to one runtime
 * (`scripts/check-portability.ts`).
 */
import type { Component } from "../runtime/component.ts";
import { scheduledStatus } from "../runtime/job-status.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import { runParser } from "../shared/vendor/optique.mjs";
import { type HubArguments, hubCommand } from "./command.ts";
import { joinHub, leaveHub } from "./host/enrollment.ts";
import { enrollmentCommand } from "./process/enrollment-command.ts";
import { serveForeground, serveScheduled } from "./process/command.ts";
import {
  hubDoctorChecks,
  hubInstallationSkip,
  systemDoctorProbes,
} from "./process/doctor.ts";
import { hubWebhookChecks } from "./process/doctor-webhooks.ts";
import { dispatcherReason, hubJobSpec, installHub } from "./process/install.ts";
import { rotateWebhook, rotateWebhookFromStdin } from "./process/rotate.ts";
import { releaseOwnerCommand } from "./process/release-owner.ts";
import { inHubContainer } from "./process/settings.ts";

/** `jig hub rotate webhook`: the rotation its options name. */
function rotateCommand(
  args: Extract<HubArguments, { action: "rotate-webhook" }>,
): number {
  if (args.finish && args.secretStdin) {
    console.error(
      "jig hub rotate webhook: --finish and --secret-stdin are two steps; run them one at a time",
    );
    return USAGE_EXIT;
  }
  if (args.finish) return rotateWebhook(args.source, { kind: "finish" });
  return args.secretStdin
    ? rotateWebhookFromStdin(args.source)
    : rotateWebhook(args.source, { kind: "fresh" });
}

/** Prints `jig hub --help` and answers its exit code. */
function printHelp(): number {
  const shown = runParser(hubCommand, "jig", ["hub", "--help"], {
    help: { option: true, onShow: (code: number) => code },
  });
  return typeof shown === "number" ? shown : 0;
}

export const hubComponent: Component<HubArguments> = {
  name: "hub",
  command: hubCommand,
  main: async (args, script) => {
    if (args.action === "help") return printHelp();
    if (args.action === "rotate-webhook") return rotateCommand(args);
    if (args.action === "serve")
      return args.scheduled
        ? serveScheduled(script)
        : serveForeground(args.settings);
    if (args.action === "join") return joinHub(args.address, args.fingerprint);
    if (args.action === "leave") return leaveHub();
    if (args.action === "release-owner") return releaseOwnerCommand(args);
    return enrollmentCommand(args);
  },
  job: hubJobSpec,
  missingOptIn: () =>
    "the hub runs under an OS user of its own: as that user, write its settings file, then run jig install hub (plugin/hub/README.md)",
  install: (request) =>
    installHub({
      confirm: request.confirm,
      remove: false,
      script: request.script,
    }),
  uninstall: (request) =>
    installHub({
      confirm: request.confirm,
      remove: true,
      machine: request.machine,
      script: request.script,
    }),
  status: () => scheduledStatus("hub", hubJobSpec(), null),
  doctorInstallationSkip: hubInstallationSkip,
  doctor: async ({ installationSkip }) => {
    const probes = systemDoctorProbes(
      () => dispatcherReason({ inspectScheduler: !inHubContainer() }),
      installationSkip,
    );
    return [
      ...(await hubDoctorChecks(probes)),
      ...(await hubWebhookChecks(probes.settingsPath, probes.identity)),
    ];
  },
  receipts: () => {
    console.log(
      "The hub keeps no receipts; its log is the resident job's (journalctl --user -u jig-hub.service).",
    );
    return 0;
  },
};
