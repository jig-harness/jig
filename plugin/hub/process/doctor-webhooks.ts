/**
 * `jig doctor hub`'s webhook checks: each served source's secrets file,
 * the GitHub App's permissions and installations, the health of its webhook subscription
 * from the App's delivery log, and a delivery probe that signs a `ping`
 * and sends it to the running hub's own webhook listener. GitHub and the
 * local listener are reached through injected probes, so the checks run
 * offline in tests.
 */
import type { DoctorCheck } from "../../runtime/component.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import {
  installationId,
  installationOwner,
  servesGithubOwner,
} from "../core/github-owners.ts";
import type { OutboundAnswer } from "../core/outbound.ts";
import { LIST_DELIVERIES_OPERATION } from "../core/redrive.ts";
import type { UnitContext } from "../core/unit.ts";
import { signBody } from "../core/webhook-signature.ts";
import { githubAppOutbound } from "./github-app.ts";
import { readServeRecord } from "./serve.ts";
import {
  type GithubAppSettings,
  type HubSettings,
  type Identity,
  readHubSettings,
} from "./settings.ts";
import {
  readSecrets,
  secretsPath,
  WEBHOOK_SOURCES,
} from "./webhook-secrets.ts";

/** The permissions the App asks for, all read-only. */
const APP_PERMISSIONS = [
  "metadata",
  "pull_requests",
  "issues",
  "checks",
  "statuses",
  "actions",
] as const;
/** How long one probe may take. */
const PROBE_MS = 10_000;
const HOUR_MS = 60 * 60 * 1000;
const INSTALLATIONS_PATH = "/app/installations";

export interface WebhookDoctorProbes {
  /** A read of GitHub's API as the App, with the next page when present. */
  github(
    app: GithubAppSettings,
    path: string,
    context?: UnitContext,
  ): Promise<Outcome<Pick<OutboundAnswer, "body" | "next">, string>>;
  /** Sends a delivery to the local webhook listener: its status and body. */
  deliver(
    url: string,
    headers: Record<string, string>,
    body: Uint8Array,
  ): Promise<Outcome<{ status: number; body: string }, string>>;
  now(): number;
}

/** One check's result; `fix` is what a person does about it. */
function check(
  id: string,
  status: DoctorCheck["status"],
  detail: string,
  fix?: string,
): DoctorCheck {
  return fix === undefined
    ? { id, status, detail }
    : { id, status, detail, fix };
}

/** Each served source's secrets file: present, the hub user's alone, one or two secrets. */
function secretsCheck(
  settings: HubSettings,
  source: (typeof WEBHOOK_SOURCES)[number],
  identity: Pick<Identity, "uid">,
): DoctorCheck {
  const id = `hub:webhook-secret:${source}`;
  const path = secretsPath(settings.secrets, source);
  const read = readSecrets(settings.secrets, source, identity);
  if (!read.ok)
    return check(
      id,
      "fail",
      read.failure.reason,
      read.failure.code === "exposed"
        ? `chmod 700 ${settings.secrets} && chmod 600 ${path}`
        : `run jig hub rotate webhook ${source} and paste the secret it prints into the webhook's settings`,
    );
  return read.value.length === 1
    ? check(id, "pass", `${path} holds one secret, the hub user's alone`)
    : check(
        id,
        "pass",
        `${path} holds two secrets while one replaces the other`,
        `once the sender signs with the newer, run jig hub rotate webhook ${source} --finish`,
      );
}

/** What the App's `GET /app` answer says is wrong with its permissions; empty when nothing is. */
export function permissionProblems(answer: unknown): string[] {
  const permissions =
    typeof answer === "object" && answer !== null
      ? (answer as { permissions?: unknown }).permissions
      : undefined;
  if (typeof permissions !== "object" || permissions === null)
    return ["the App's answer names no permissions"];
  const held = permissions as Record<string, unknown>;
  const problems: string[] = [];
  if ("contents" in held)
    problems.push("it asks for Contents, which the hub never reads");
  for (const [name, level] of Object.entries(held))
    if (level === "write" || level === "admin")
      problems.push(`it asks to ${level} ${name}; the hub only reads`);
  for (const name of APP_PERMISSIONS)
    if (held[name] !== "read") problems.push(`it does not read ${name}`);
  return problems;
}

async function appCheck(
  app: GithubAppSettings,
  probes: WebhookDoctorProbes,
): Promise<DoctorCheck> {
  const id = "hub:github-app";
  const answer = await probes.github(app, "/app");
  if (!answer.ok)
    return check(
      id,
      "fail",
      `cannot read the App ${app.id}: ${answer.failure.reason}`,
    );
  const problems = permissionProblems(answer.value.body);
  return problems.length === 0
    ? check(
        id,
        "pass",
        `the App ${app.id} reads ${APP_PERMISSIONS.join(", ")}, and nothing more`,
      )
    : check(
        id,
        "fail",
        `the App ${app.id}'s permissions: ${problems.join("; ")}`,
        "in the App's settings, give it read access to Metadata, Pull requests, Issues, Checks, Commit statuses and Actions, and no other permission (plugin/hub/README.md)",
      );
}

function installationLabel(
  entry: unknown,
): Outcome<{ owner: string; label: string }, "invalid"> {
  const owner = installationOwner(entry);
  if (!isRecord(entry) || owner === undefined || !/^[a-z0-9_-]+$/i.test(owner))
    return failed("invalid", "an installation names no account login");
  const id = installationId(entry.id);
  if (id === undefined)
    return failed("invalid", "an installation has no valid id");
  const selection = entry.repository_selection;
  if (selection !== "all" && selection !== "selected")
    return failed(
      "invalid",
      `installation ${id} names no repository selection`,
    );
  return ok({
    owner,
    label: `${owner} (installation ${id}, ${selection} repositories)`,
  });
}

type InstallationLabel = { owner: string; label: string };

function installationLabels(
  body: unknown,
): Outcome<InstallationLabel[], "invalid"> {
  if (!Array.isArray(body))
    return failed("invalid", "GitHub's answer is not a list of installations");
  const labels: InstallationLabel[] = [];
  for (const entry of body) {
    const installation = installationLabel(entry);
    if (!installation.ok) return installation;
    labels.push(installation.value);
  }
  return ok(labels);
}

async function listInstallations(
  app: GithubAppSettings,
  probes: WebhookDoctorProbes,
): Promise<Outcome<InstallationLabel[], string>> {
  const context = probeContext(probes.now());
  const seen = new Set<string>();
  const labels: InstallationLabel[] = [];
  let path: string | null = `${INSTALLATIONS_PATH}?per_page=100`;
  while (path !== null) {
    if (context.signal.aborted || probes.now() >= context.deadlineAt)
      return failed("unreachable", "the inventory probe timed out");
    if (seen.has(path) || path.split("?", 1)[0] !== INSTALLATIONS_PATH)
      return failed("invalid", "GitHub supplied an invalid next page");
    seen.add(path);
    const page = await probes.github(app, path, context);
    if (!page.ok) return page;
    const listed = installationLabels(page.value.body);
    if (!listed.ok) return listed;
    labels.push(...listed.value);
    path = page.value.next ?? null;
  }
  return ok(labels);
}

/** The App's installation inventory, including accounts outside the served list. */
async function installationsCheck(
  app: GithubAppSettings,
  owners: readonly string[] | undefined,
  probes: WebhookDoctorProbes,
): Promise<DoctorCheck> {
  const id = "hub:github-installations";
  const listed = await listInstallations(app, probes);
  if (!listed.ok)
    return check(
      id,
      "fail",
      `cannot read the App's installations: ${listed.failure.reason}`,
    );
  const installations = listed.value.map(({ owner, label }) => {
    const served = servesGithubOwner(owners, owner);
    return {
      served,
      label: served ? label : `${label} is outside webhooks.github.owners`,
    };
  });
  const detail =
    installations.length === 0
      ? "the App has no installations"
      : installations.map(({ label }) => label).join(", ");
  return installations.every(({ served }) => served)
    ? check(id, "pass", detail)
    : check(
        id,
        "fail",
        detail,
        "uninstall the App from the unlisted accounts, or add their logins to webhooks.github.owners",
      );
}

/** The App's webhook subscription, from its delivery log: failing when the last hour's deliveries mostly failed. */
async function subscriptionCheck(
  app: GithubAppSettings,
  probes: WebhookDoctorProbes,
): Promise<DoctorCheck> {
  const id = "hub:github-subscription";
  const log = await probes.github(app, "/app/hook/deliveries?per_page=100");
  if (!log.ok)
    return check(
      id,
      "fail",
      `cannot read the App's delivery log: ${log.failure.reason}`,
    );
  const { body } = log.value;
  if (!Array.isArray(body))
    return check(
      id,
      "warn",
      "cannot read the App's delivery log: its answer is not a list of deliveries",
    );
  const since = probes.now() - HOUR_MS;
  const recent = body.filter(
    (entry: { delivered_at?: unknown }) =>
      typeof entry?.delivered_at === "string" &&
      parseMs(entry.delivered_at) >= since,
  ) as { status?: unknown }[];
  const failed = recent.filter((entry) => entry.status !== "OK").length;
  if (recent.length === 0)
    return check(id, "pass", "no deliveries in the last hour");
  return failed * 2 > recent.length
    ? check(
        id,
        "fail",
        `${failed} of the last hour's ${recent.length} deliveries failed`,
        "check the tunnel publishes /webhooks/ to webhooks.listen, and that the App's webhook secret is the newest in the secrets file",
      )
    : check(
        id,
        "pass",
        `${recent.length - failed} of the last hour's ${recent.length} deliveries were acknowledged`,
      );
}

/** The webhook listener's address: what the running hub recorded, else null when it is not running. */
function listenerUrl(settings: HubSettings): string | null {
  const recorded = readServeRecord(settings.database);
  const webhook = recorded?.listeners.find(
    (listener) => listener.name === "webhook",
  );
  return webhook === undefined ? null : `${webhook.address}/webhooks/github`;
}

/** Signs a `ping` with the newest secret and sends it to the running hub: it must be acknowledged. */
async function probeCheck(
  settings: HubSettings,
  identity: Pick<Identity, "uid">,
  probes: WebhookDoctorProbes,
): Promise<DoctorCheck> {
  const id = "hub:delivery-probe";
  const url = listenerUrl(settings);
  if (url === null) return check(id, "skip", "the hub is not running");
  const secrets = readSecrets(settings.secrets, "github", identity);
  if (!secrets.ok)
    return check(id, "skip", "no GitHub webhook secret to sign a ping with");
  const body = new TextEncoder().encode(
    JSON.stringify({ zen: "jig doctor hub", hook_id: 0 }),
  );
  const signature = await signBody(secrets.value.at(-1) as string, body);
  const sent = await probes.deliver(
    url,
    {
      "content-type": "application/json",
      "x-github-event": "ping",
      "x-github-delivery": `doctor-${probes.now()}`,
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  );
  if (!sent.ok)
    return check(id, "fail", `cannot reach ${url}: ${sent.failure.reason}`);
  const acknowledged =
    sent.value.status === 200 && sent.value.body.includes('"ping"');
  return acknowledged
    ? check(id, "pass", `a signed ping to ${url} was acknowledged`)
    : check(
        id,
        "fail",
        `a signed ping to ${url} answered ${sent.value.status}: ${sent.value.body.slice(0, 200)}`,
      );
}

/** Every webhook check for the sources the settings serve. */
export async function webhookDoctorChecks(
  settings: HubSettings,
  identity: Pick<Identity, "uid">,
  probes: WebhookDoctorProbes,
): Promise<DoctorCheck[]> {
  const sources = settings.webhookSources;
  if (sources.github === null && sources.linear === null)
    return [
      check(
        "hub:webhooks",
        "skip",
        "no webhook source is served (webhooks.github, webhooks.linear)",
      ),
    ];
  const checks = WEBHOOK_SOURCES.filter(
    (source) => sources[source] !== null,
  ).map((source) => secretsCheck(settings, source, identity));
  if (sources.github !== null) {
    const { app, owners } = sources.github;
    if (app === null)
      checks.push(
        check(
          "hub:github-app",
          "warn",
          "no GitHub App is configured, so failed deliveries are not redriven",
          "set webhooks.github.app (plugin/hub/README.md)",
        ),
      );
    else
      checks.push(
        await appCheck(app, probes),
        await installationsCheck(app, owners, probes),
        await subscriptionCheck(app, probes),
      );
    checks.push(await probeCheck(settings, identity, probes));
  }
  if (sources.linear !== null)
    checks.push(
      check(
        "hub:linear-subscription",
        "warn",
        "not checked: the hub holds no Linear credential to read its webhooks with",
      ),
    );
  return checks;
}

function probeContext(now: number): UnitContext {
  return {
    unit: "doctor:hub",
    signal: AbortSignal.timeout(PROBE_MS),
    deadlineAt: now + PROBE_MS,
  };
}

/** The probes on this machine: GitHub through the App's transport, the listener through `fetch`. */
function systemWebhookProbes(
  identity: Pick<Identity, "uid">,
  database: string,
): WebhookDoctorProbes {
  return {
    github: async (app, path, context = probeContext(currentMs())) => {
      const answered = await githubAppOutbound({
        app,
        identity,
        database,
      }).call(context, {
        system: "github",
        operation: path.startsWith("/app/hook")
          ? LIST_DELIVERIES_OPERATION
          : `GET ${path.split("?", 1)[0]}`,
        repository: null,
        read: true,
        method: "GET",
        path,
      });
      return answered.ok
        ? answered
        : failed(
            answered.failure.code,
            answered.failure.reason,
            answered.failure.cause,
          );
    },
    deliver: async (url, headers, body) => {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(PROBE_MS),
        });
        return ok({ status: response.status, body: await response.text() });
      } catch (error) {
        return failed(
          "unreachable",
          error instanceof Error ? error.message : String(error),
          error,
        );
      }
    },
    now: currentMs,
  };
}

/**
 * `jig doctor hub`'s webhook checks on this machine, for the settings at
 * `settingsPath`; none when they cannot be read, which the hub's own
 * checks (`doctor.ts`) report.
 */
export async function hubWebhookChecks(
  settingsPath: string,
  identity: Pick<Identity, "uid">,
): Promise<DoctorCheck[]> {
  const settings = readHubSettings(settingsPath);
  if (!settings.ok) return [];
  return webhookDoctorChecks(
    settings.value,
    identity,
    systemWebhookProbes(identity, settings.value.database),
  );
}
