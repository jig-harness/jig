/**
 * Optique command definition for `jig hub`. Kept separate from `component.ts`
 * so `jig --help`, `jig hub --help`, and shell completion parse without
 * loading hub servers, SQLite, or webhook handlers.
 */
import { pathValue } from "../shared/command-line.ts";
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
  string,
  withDefault,
} from "../shared/vendor/optique.mjs";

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

const releaseOwner = command(
  "release-owner",
  object({
    action: constant("release-owner"),
    repository: argument(string({ metavar: "OWNER/REPOSITORY" })),
    settings: settingsOption(),
    retry: option("--retry", {
      description: message`Finish an interrupted release using its original designation.`,
    }),
    to: optional(
      option("--to", string({ metavar: "HOST-ID" }), {
        description: message`After the drain, issue an offline owner proof for this enrolled host.`,
      }),
    ),
    undo: option("--undo", {
      description: message`Wait for enrolled hosts to clear their local claims before returning ownership to the hub.`,
    }),
  }),
  {
    brief: message`Disable the hub's owner lease for a repository and wait for its owner duties to drain.`,
  },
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

export const hubCommand = command(
  "hub",
  withDefault(
    or(
      serve,
      join,
      leave,
      approve,
      revoke,
      status,
      backup,
      releaseOwner,
      rotate,
    ),
    {
      action: "help" as const,
    },
  ),
  {
    brief: message`The hub, an optional shared control plane for many hosts' dispatchers.`,
    description: message`The hub keeps one view of the forge and the tracker for every host enrolled in it. jig install hub installs jig hub serve as a resident job of the hub's own OS user; jig doctor hub checks its user, file modes and interfaces. See plugin/hub/README.md.`,
  },
);

export type HubArguments = InferValue<typeof hubCommand>;
