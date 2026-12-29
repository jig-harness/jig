// Scope: `doctor` of an installed hub: whether the dashboard's host name serves
// only the front, on one port, and that the hub's own check runs as the hub's
// account.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../hub-install/commands.ts";
import { hostNameFinding, installedDoctor } from "../hub-install/doctor.ts";

const HOST = "machine.example.ts.net";
const ORIGIN = `https://${HOST}:8450`;
const SOCKET = "/run/jig-hub/front.sock";

const web = (port: number, proxy = `unix:${SOCKET}`) => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`${HOST}:${port}`]: { Handlers: { "/": { Proxy: proxy } } } },
});
const both = (one: ReturnType<typeof web>, other: ReturnType<typeof web>) => ({
  TCP: { ...one.TCP, ...other.TCP },
  Web: { ...one.Web, ...other.Web },
});
const other = web(3_000, "http://127.0.0.1:3000");

test.each<[what: string, status: object, says: string]>([
  ["the front alone", web(8450), "ok host name: Tailscale Serve has only"],
  [
    "another service on another port",
    both(web(8450), other),
    `warn host name: Tailscale Serve has more on ${HOST} than the front: port 3000.`,
  ],
  [
    "another service while a command runs",
    { ...web(8450), Foreground: { session: other } },
    `warn host name: Tailscale Serve has more on ${HOST} than the front: port 3000.`,
  ],
  [
    "another service on the front's port while a command runs",
    {
      ...web(8450),
      Foreground: { session: web(8450, "http://127.0.0.1:3000") },
    },
    "fail host name: Tailscale Serve already uses port 8450.",
  ],
  [
    "the front once more while a command runs",
    { ...web(8450), Foreground: { session: web(8450) } },
    "ok host name: Tailscale Serve has only",
  ],
  [
    "a plain TCP port",
    { ...web(8450), TCP: { ...web(8450).TCP, "5432": { TCPForward: "x" } } },
    `warn host name: Tailscale Serve has more on ${HOST} than the front: port 5432.`,
  ],
  [
    "another service beside the front on its port",
    {
      ...web(8450),
      Web: {
        [`${HOST}:8450`]: {
          Handlers: {
            "/": { Proxy: `unix:${SOCKET}` },
            "/notes": { Proxy: "http://127.0.0.1:3000" },
          },
        },
      },
    },
    "fail host name: Tailscale Serve already uses port 8450.",
  ],
  [
    "the open internet",
    { ...web(8450), AllowFunnel: { [`${HOST}:8450`]: true } },
    "fail host name: Tailscale Funnel is enabled.",
  ],
  [
    "the front under another host name only",
    {
      ...web(8450),
      Web: {
        "other.example.ts.net:8450": {
          Handlers: { "/": { Proxy: `unix:${SOCKET}` } },
        },
      },
    },
    `fail host name: Tailscale Serve does not lead ${HOST}, port 8450, to the front.`,
  ],
  [
    "no front",
    other,
    `fail host name: Tailscale Serve does not lead ${HOST}, port 8450`,
  ],
  [
    "nothing",
    {},
    `fail host name: Tailscale Serve does not lead ${HOST}, port 8450`,
  ],
])("the dashboard's host name with %s", (_what, status, says) => {
  const { level, check, text } = hostNameFinding(
    JSON.stringify(status),
    ORIGIN,
    SOCKET,
  );
  expect(`${level} ${check}: ${text}`).toStartWith(says);
});

test("an empty status is no route to the front", () => {
  expect(hostNameFinding("", ORIGIN, SOCKET)).toMatchObject({
    level: "fail",
    text: `Tailscale Serve does not lead ${HOST}, port 8450, to the front.`,
  });
});

test("the hub's check runs as the hub's account, and the host name after it", () => {
  const directory = mkdtempSync(join(tmpdir(), "jig-hub-doctor-"));
  try {
    const layout = {
      hubHome: directory,
      etcDir: directory,
      runDir: "/run/jig-hub",
    };
    const settings = { dashboardOrigin: ORIGIN, oidc: {} };
    writeFileSync(join(directory, "hub.json"), JSON.stringify(settings));
    const ran: object[] = [];
    const answers = { hub: 0, served: 0 };
    const runner: Runner = (command, options = {}) => {
      const { uid, gid } = options;
      ran.push({ command: command.slice(-2), uid, gid });
      return command.includes("doctor")
        ? {
            exitCode: answers.hub,
            stdout: "ok   settings: Good.\n",
            stderr: "",
          }
        : {
            exitCode: answers.served,
            stdout: JSON.stringify(web(8450)),
            stderr: "",
          };
    };
    const doctor = () =>
      installedDoctor({ installed: "/opt/jig/one", layout, runner });
    expect(doctor()).toEqual({
      lines: [
        "ok   settings: Good.",
        `ok   host name: Tailscale Serve has only the front on ${HOST}, on port 8450.`,
      ],
      failed: false,
    });
    expect(ran).toEqual([
      {
        command: ["doctor", join(directory, "hub.json")],
        uid: process.getuid?.(),
        gid: process.getgid?.(),
      },
      { command: ["status", "--json"], uid: undefined, gid: undefined },
    ]);
    answers.hub = 1;
    expect(doctor().failed).toBe(true);
    Object.assign(answers, { hub: 0, served: 1 });
    expect(doctor()).toMatchObject({
      lines: [
        "ok   settings: Good.",
        "fail host name: Tailscale Serve's status cannot be read.",
      ],
      failed: true,
    });
    // Without company sign-in, the hub's own answer is all there is.
    writeFileSync(join(directory, "hub.json"), "{}");
    answers.hub = 1;
    expect(doctor()).toEqual({ lines: ["ok   settings: Good."], failed: true });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("doctor starts from a clone that only has its dependencies, like the installer", async () => {
  const generated: string[] = [];
  const { success } = await Bun.build({
    entrypoints: [join(import.meta.dir, "../hub-install/doctor.ts")],
    target: "bun",
    plugins: [
      {
        name: "generated files",
        setup(build) {
          build.onLoad({ filter: /[\\/]generated[\\/]/ }, ({ path }) => {
            generated.push(path);
            return undefined;
          });
        },
      },
    ],
  });
  expect(success).toBe(true);
  expect(generated).toEqual([]);
});
