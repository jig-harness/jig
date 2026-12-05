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
import { pathValue, USAGE_EXIT } from "../shared/command-line.ts";
import {
  argument,
  choice,
  command,
  constant,
  type InferValue,
  message,
  object,
  option,
  optional,
  or,
  runParser,
  string,
  withDefault,
} from "../shared/vendor/optique.mjs";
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
import { inHubContainer } from "./process/settings.ts";

const serve = command(
  "serve",
  object({
    action: constant("serve"),
    settings: optional(
      option("--settings", pathValue, {
        description: message`The hub's settings file. Without it, the image's mounted settings or ~/.jig/hub/settings.yaml.`,
      }),
    ),
    scheduled: option("--scheduled", {
      description: message`What the resident job runs: the hub as jig install hub recorded, in its image or this process, until its settings or the installed copy change.`,
    }),
  }),
  {
    brief: message`Run the hub: its listeners, its timers and its worker, until stopped.`,
    description: message`Listens for the host protocol under /v1/ on loopback and the private network's addresses only, for webhooks under /webhooks/ on an address of its own, and for the feed on a Unix socket or loopback with the front's secret, as the settings file says. Refuses a settings file or database directory another user can read.`,
  },
);

const settingsOption = () =>
  optional(
    option("--settings", pathValue, {
      description: message`The hub's settings file. Without it, the image's mounted settings or ~/.jig/hub/settings.yaml.`,
    }),
  );
const fingerprintOption = () =>
  optional(
    option("--fingerprint", string({ metavar: "SHA256" }), {
      description: message`The hub fingerprint confirmed by the operator.`,
    }),
  );

const join = command(
  "join",
  object({
    action: constant("join"),
    address: argument(string({ metavar: "ADDRESS" })),
    fingerprint: fingerprintOption(),
  }),
  { brief: message`Enroll this host at the hub address.` },
);

const leave = command(
  "leave",
  object({
    action: constant("leave"),
  }),
  { brief: message`Remove this host's local hub credentials and pin.` },
);

const approve = command(
  "approve",
  object({
    action: constant("approve"),
    code: argument(string({ metavar: "CODE" })),
    settings: settingsOption(),
    fingerprint: fingerprintOption(),
    deny: option("--deny", {
      description: message`Record a refused approval.`,
    }),
  }),
  { brief: message`Inspect and approve a joining host as the hub's user.` },
);

const revoke = command(
  "revoke",
  object({
    action: constant("revoke"),
    host: argument(string({ metavar: "HOST" })),
    settings: settingsOption(),
  }),
  { brief: message`Revoke an enrolled host's credentials.` },
);

const status = command(
  "status",
  object({
    action: constant("status"),
    settings: settingsOption(),
    json: option("--json"),
  }),
  { brief: message`Show the hub's fingerprint and enrolled hosts.` },
);

const backup = command(
  "backup",
  object({
    action: constant("backup"),
    settings: settingsOption(),
  }),
  { brief: message`Back up the identity, enrollments and their audit trail.` },
);

const rotate = command(
  "rotate",
  command(
    "webhook",
    object({
      action: constant("rotate-webhook"),
      source: argument(
        choice(["github", "linear"] as const, { metavar: "SOURCE" }),
        {
          description: message`The webhook source: github or linear.`,
        },
      ),
      finish: option("--finish", {
        description: message`Drop the older of the two live secrets, once the sender signs with the newer.`,
      }),
      secretStdin: option("--secret-stdin", {
        description: message`Take the new secret from standard input instead of making one: for a sender, such as Linear, that makes a webhook's secret itself. At least 32 characters, with no whitespace.`,
      }),
    }),
    {
      brief: message`Rotate a webhook source's secret without dropping a delivery.`,
      description: message`Adds a fresh secret beside the live one in ~/.jig/hub/secrets/webhook-<source> and prints it once, to paste into the GitHub App's or the Linear application's webhook settings; with --secret-stdin, adds the secret the sender made, read from standard input, instead. The hub takes either while both are live. With --finish, drops the older. Refuses a third secret, and a finish with one live.`,
    },
  ),
  {
    brief: message`Rotate one of the hub's secrets.`,
  },
);

const hubCommand = command(
  "hub",
  withDefault(or(serve, join, leave, approve, revoke, status, backup, rotate), {
    action: "help" as const,
  }),
  {
    brief: message`The hub, an optional shared control plane for many hosts' dispatchers.`,
    description: message`The hub keeps one view of the forge and the tracker for every host enrolled in it. jig install hub installs jig hub serve as a resident job of the hub's own OS user; jig doctor hub checks its user, file modes and interfaces. See plugin/hub/README.md.`,
  },
);

type HubArguments = InferValue<typeof hubCommand>;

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
