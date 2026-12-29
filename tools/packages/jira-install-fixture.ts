// Scope: machines with an installed Hub that knows nothing of Jira yet, for the
// tests of `tools/hub-install/jira.ts`, and the operator who runs it there.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { installEnv } from "./artifact-check.ts";
import { withProgram } from "./hub-program-install.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { layoutIn } from "./jira-install-layout.ts";
import {
  answerConsent,
  type Atlassian,
  atlassian,
  CALLBACK,
  HUB_ACCOUNT,
  PRELOAD,
  renewerOf,
  SITE,
  withTestFolder,
} from "./jira-sign-in-fixture.ts";

export const NEW_ACCOUNT = "7c20a2844c20165700ede99z";
export const PROJECT_ID = "10000";
export const TIMER = "jig-renew-jira@read.timer";
type Client = "read" | "next" | "other";
const COPY = "a".repeat(40);

/** The installer's command as one file, with the folder of the test. */
async function driverIn(cwd: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dirname, "jira-install-driver.ts")],
    target: "bun",
  });
  const [output] = built.outputs;
  if (!output) throw new HubFixtureError("the driver was not built");
  const file = join(cwd, "jira-install-driver.js");
  writeFileSync(file, withTestFolder(await output.text()));
  return file;
}

const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;

function hubSettings(root: string) {
  return {
    instanceId: "hub",
    databasePath: join(root, "hub-home", "hub.sqlite"),
    dashboardOrigin: "https://hub.example.com",
    sources: {
      github: {
        tokenFile: join(root, "hub-home", "github-token"),
        callsPerHour: 1_200,
        webhookSecretFiles: [join(root, "hub-home", "webhook-secret")],
        repositories: [
          {
            owner: "example-owner",
            ownerId: "9001",
            name: "sample",
            repositoryId: "1001",
          },
        ],
      },
    },
  };
}

/** One machine. `url` is where Atlassian's stand-in answers. */
function machineIn(cwd: string, driver: string, jira: Atlassian, url: string) {
  const root = join(realpathSync(cwd), crypto.randomUUID());
  const layout = layoutIn(root);
  const signIns = join(root, "sign-ins");
  const folder = join(signIns, `${SITE}-read`);
  const clock = join(root, "clock");
  const hubConfig = join(layout.etcDir, "hub.json");
  const copy = join(layout.installRoot, COPY);
  for (const directory of [
    layout.etcDir,
    layout.hubHome,
    layout.runDir,
    layout.systemdDir,
    copy,
  ])
    mkdirSync(directory, { recursive: true, mode: 0o755 });
  symlinkSync(dirname(renewerOf(cwd)), join(copy, "hub"));
  writeFileSync(layout.marker, `jig-hub-install\n${copy}\n`, { mode: 0o644 });
  const before = json(hubSettings(root));
  writeFileSync(hubConfig, before, { mode: 0o644 });
  writeFileSync(
    join(root, "machine.json"),
    JSON.stringify({ active: [], running: before, bound: [] }),
  );
  const settings = (
    client: Client = "read",
    changed: Readonly<Record<string, unknown>> = {},
  ): string => {
    const file = join(root, `${client}.json`);
    const secret = join(root, `${client}-secret`);
    writeFileSync(secret, `${jira.clients[client].secret}\n`, { mode: 0o600 });
    writeFileSync(
      file,
      JSON.stringify({
        clientId: jira.clients[client].id,
        clientSecretFile: secret,
        cloudId: SITE,
        site: "https://example.atlassian.net",
        callsPerHour: 600,
        projects: { [PROJECT_ID]: { key: "ABC", repositoryId: "1001" } },
        ...changed,
      }),
    );
    return file;
  };

  /** Runs the command, and signs in as `as` when it asks for an account. */
  async function run(
    args: readonly string[],
    {
      as = HUB_ACCOUNT,
      client = "read",
      env = {},
      confirm = "yes",
    }: {
      as?: string;
      client?: Client;
      env?: Record<string, string>;
      confirm?: string;
    } = {},
  ) {
    writeFileSync(clock, String(jira.offsetMs));
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        "--preload",
        PRELOAD,
        driver,
        root,
        ...args,
      ],
      {
        cwd: root,
        env: {
          ...installEnv(root, join(root, "denied.log")),
          // The lock of the installer is a program of the machine.
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          JIG_TEST_ATLASSIAN_URL: url,
          JIG_TEST_CLOCK_FILE: clock,
          JIG_TEST_SIGN_INS: signIns,
          JIG_TEST_PRELOADS: PRELOAD,
          ...env,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
        killSignal: "SIGKILL",
      },
    );
    const { said, rest, asked } = await answerConsent(child, jira, {
      paste: (state) =>
        `${CALLBACK}?state=${state}&code=${jira.agree(client, as)}`,
      confirm,
    });
    const [stdout, stderr] = await Promise.all([
      rest(),
      child.stderr.text(),
      child.exited,
    ]);
    return {
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      stdout: said + stdout,
      stderr,
      hasAsked: asked !== undefined,
    };
  }

  /** Every file and directory with its rights, and what each file holds. */
  function files(at = root): Record<string, string> {
    return Object.fromEntries(
      readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
        const path = join(at, entry.name);
        if (entry.isSymbolicLink()) return [];
        const mode = (statSync(path).mode & 0o7777).toString(8);
        const name = path.slice(root.length + 1);
        return entry.isDirectory()
          ? [[name, mode], ...Object.entries(files(path))]
          : [[name, `${mode} ${readFileSync(path, "utf8")}`]];
      }),
    );
  }

  return {
    root,
    layout,
    folder,
    signIns,
    hubConfig,
    /** The Hub's settings before anything was done. */
    before,
    settings,
    run,
    files,
    /** What the machine has beyond the test's own files. */
    installed: () =>
      Object.fromEntries(
        Object.entries(files()).filter(([name]) =>
          /^(?:etc|systemd|sign-ins|machine)/.test(name),
        ),
      ),
    machine: () => JSON.parse(readFileSync(join(root, "machine.json"), "utf8")),
    signIn: () =>
      JSON.parse(readFileSync(join(folder, "sign-in.json"), "utf8")),
    token: () => readFileSync(join(folder, "token"), "utf8").split("\n")[0],
    hasSignIn: () => existsSync(join(folder, "sign-in.json")),
    /** Every secret outside the sign-in and the files the person wrote. */
    leaked: (printed: string) =>
      jira.secrets.filter(
        (secret) =>
          printed.includes(secret) ||
          Object.entries(files()).some(
            ([name, text]) =>
              text.includes(secret) &&
              !/^(?:sign-ins\/|(?:read|next|other)-secret$)/.test(name),
          ),
      ),
  };
}

export type Machine = ReturnType<typeof machineIn> & {
  readonly jira: Atlassian;
};

/** `machine()` gives a new machine and the Atlassian that it asks. */
export async function withJiraMachines(
  check: (machine: () => Machine) => Promise<void>,
): Promise<void> {
  await withProgram(async ({ cwd }) => {
    const driver = await driverIn(cwd);
    const servers: Bun.Server<undefined>[] = [];
    try {
      await check(() => {
        const jira = atlassian();
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (request) => jira.answer(request),
        });
        servers.push(server);
        return Object.assign(machineIn(cwd, driver, jira, server.url.href), {
          jira,
        });
      });
    } finally {
      await Promise.all(servers.map((server) => server.stop(true)));
    }
  });
}
