// Scope: `doctor` for an installed single-machine hub: the hub's own check of
// company sign-in, run as the hub's account, and the one thing the hub cannot
// see: whether the dashboard's host name serves only the front, on one port. A
// browser sends the session's cookie to every port of a host name. Where Jira
// is set up, it says how that stands. It changes nothing.
import { statSync } from "node:fs";
import { join } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import {
  type Finding,
  findingLine,
} from "../../packages/hub/src/program/finding.ts";
import { runCommand, type Runner } from "./commands.ts";
import { readJson } from "./config.ts";
import { jiraFindings } from "./jira-doctor.ts";
import { type HubInstallLayout, layoutWith, pathsOf } from "./layout.ts";
import { serveState } from "./services.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "usage: sudo bun --no-env-file tools/hub-install/doctor.ts --installed <dir>";

const hostName = (level: Finding["level"], text: string): Finding => ({
  level,
  check: "host name",
  text,
});

/** The ports that Serve holds, for good or while a command runs. */
function servedPorts(status: unknown): readonly number[] {
  if (!isRecord(status)) return [];
  const { TCP, Web, Foreground } = status;
  const web = isRecord(Web) ? Object.keys(Web) : [];
  return [
    ...(isRecord(TCP) ? Object.keys(TCP) : []),
    ...web.map((name) => name.slice(name.lastIndexOf(":") + 1)),
  ]
    .map(Number)
    .concat(
      isRecord(Foreground)
        ? Object.values(Foreground).flatMap(servedPorts)
        : [],
    );
}

/** What each route that Serve holds while a command runs says about the port. */
function foregroundConflict(
  status: unknown,
  frontSocket: string,
  port: number,
) {
  if (!isRecord(status) || !isRecord(status.Foreground)) return undefined;
  return Object.values(status.Foreground)
    .map((one) => serveState(JSON.stringify(one), frontSocket, port))
    .find((one) => one.state === "conflict");
}

/** Whether Serve has a route for this very host name and port. */
const hasRoute = (status: unknown, name: string) =>
  isRecord(status) && isRecord(status.Web) && Object.hasOwn(status.Web, name);

/** What Tailscale Serve's own status says about the dashboard's host name. */
export function hostNameFinding(
  status: string,
  dashboardOrigin: unknown,
  frontSocket: string,
): Finding {
  const url =
    typeof dashboardOrigin === "string" ? URL.parse(dashboardOrigin) : null;
  if (!url) return hostName("fail", "The hub has no dashboardOrigin.");
  const port = Number(url.port || 443);
  const front = serveState(status, frontSocket, port);
  if (front.state === "conflict") return hostName("fail", `${front.reason}.`);
  // An empty answer is no JSON, and it means that Serve has no route.
  const served: unknown = front.state === "absent" ? {} : JSON.parse(status);
  const conflict = foregroundConflict(served, frontSocket, port);
  if (conflict) return hostName("fail", `${conflict.reason}.`);
  // The route of another host name on this port does not serve the dashboard's.
  if (!hasRoute(served, `${url.hostname}:${port}`))
    return hostName(
      "fail",
      `Tailscale Serve does not lead ${url.hostname}, port ${port}, to the front.`,
    );
  const others = [...new Set(servedPorts(served))]
    .filter((one) => one !== port)
    .toSorted((a, b) => a - b);
  return others.length
    ? hostName(
        "warn",
        `Tailscale Serve has more on ${url.hostname} than the front: port ${others.join(", ")}. What answers there gets the cookies of signed-in people. Move it to another host name.`,
      )
    : hostName(
        "ok",
        `Tailscale Serve has only the front on ${url.hostname}, on port ${port}.`,
      );
}

export interface DoctorOptions {
  readonly installed: string;
  readonly layout?: Partial<HubInstallLayout>;
  readonly runner?: Runner;
}

/** Every line to print, and whether a check failed. */
export function installedDoctor(options: DoctorOptions): {
  readonly lines: readonly string[];
  readonly failed: boolean;
} {
  const { installed, runner = runCommand } = options;
  const layout = layoutWith(options.layout);
  const paths = pathsOf(layout);
  const { hubConfig, frontSocket } = paths;
  const { uid, gid } = statSync(layout.hubHome);
  const hub = join(installed, "hub");
  const said = runner(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      join(hub, "main.js"),
      "doctor",
      hubConfig,
    ],
    { cwd: hub, env: { HOME: layout.hubHome }, uid, gid },
  );
  const lines = said.stdout.split("\n").filter((line) => line !== "");
  if (!lines.length)
    throw new HubInstallError(
      `The hub's doctor did not run: ${said.stderr.trim()}`,
    );
  const settings = readJson(hubConfig);
  const { oidc, dashboardOrigin } = isRecord(settings) ? settings : {};
  const findings = [
    ...jiraFindings(
      {
        installed,
        bun: process.execPath,
        layout,
        paths,
        hub: { uid, gid },
        runner,
      },
      join(layout.etcDir, "jira-read.json"),
    ),
  ];
  if (oidc !== undefined) {
    const served = runner(["tailscale", "serve", "status", "--json"], {
      timeoutMs: 30_000,
    });
    findings.push(
      served.exitCode === 0
        ? hostNameFinding(served.stdout, dashboardOrigin, frontSocket)
        : hostName("fail", "Tailscale Serve's status cannot be read."),
    );
  }
  return {
    lines: [...lines, ...findings.map(findingLine)],
    failed:
      said.exitCode !== 0 || findings.some(({ level }) => level === "fail"),
  };
}

async function main(): Promise<number> {
  const { values } = strictOptions(
    { args: process.argv.slice(2), options: { installed: { type: "string" } } },
    USAGE,
  );
  if (!values.installed) throw new HubInstallError(USAGE);
  const { lines, failed } = installedDoctor({ installed: values.installed });
  for (const line of lines) console.log(line);
  return failed ? 1 : 0;
}

if (import.meta.main) cli(main);
