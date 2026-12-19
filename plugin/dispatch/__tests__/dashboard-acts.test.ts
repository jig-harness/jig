/**
 * The dashboard's act route (`dashboard.acts`): absent unless the machine
 * file sets it and absent on the TCP address whatever it sets; on the
 * private socket, refused (403, and a line in the act log) for a foreign
 * origin, a missing `Sec-Fetch-Site`, a body that is not a JSON object and
 * an ungranted login; every verb refused, since each runs `jig send`, which
 * this release does not carry; `merge` refused as a person's act.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { type Dashboard, serveDashboard } from "../dashboard.ts";
import {
  type ActLine,
  actLogPath,
  readActs,
} from "../lib/dashboard-act-log.ts";
import type { ActsOptions } from "../lib/dashboard-acts.ts";
import type { ActRunner, SendRun } from "../lib/dashboard-act-send.ts";

const LISTEN = { host: "127.0.0.1", port: null } as const;
const FRONT = "https://host.example.ts.net:8443/";
const ORIGIN = "https://host.example.ts.net:8443";
const LOGIN = "me@example.com";
const ADDRESS = "drive@owner/repo#12";
const GRANT = JSON.stringify({
  "jig-harness.dev/cap/dashboard": [{ acts: true }],
});
const PLAN = [
  `jig send ${ADDRESS} answer (dry run)`,
  "  repository owner/repo",
  "  writes as  octocat, the login the forge client here is signed in as",
  "  undo       answer again; each person's latest answer counts,",
  "             so a later answer replaces this one",
  "dry run: nothing was written.",
].join("\n");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-dash-acts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Call {
  argv: readonly string[];
  env: Record<string, string>;
}

/** A stand-in for `jig send` that prints the plan; `hold` keeps each run open until released. */
function fakeRunner(hold = false) {
  const calls: Call[] = [];
  const pending: Array<() => void> = [];
  const run: ActRunner = async (argv, env) => {
    calls.push({ argv, env });
    if (hold) await new Promise<void>((settle) => pending.push(settle));
    const dryRun = argv.includes("--dry-run");
    const result: SendRun = {
      exit: 0,
      stdout: dryRun
        ? PLAN
        : `${PLAN.replace(" (dry run)", "").replace("\ndry run: nothing was written.", "")}\n  sent       https://example.test/c/1`,
      stderr: "",
    };
    return ok(result);
  };
  return {
    run,
    calls,
    release: () => {
      for (const settle of pending.splice(0)) settle();
    },
  };
}

interface World {
  socket: string;
  root: string;
  served: Dashboard;
  clock: { ms: number };
}

function world(
  acts: Partial<Omit<ActsOptions, "root" | "now">> | null = {},
): World {
  const dir = scratch();
  const socket = join(dir, "d.sock");
  const root = join(dir, "state");
  const clock = { ms: currentMs() };
  const served = serveDashboard({
    listen: LISTEN,
    port: 0,
    root,
    token: "fixture-token",
    socket,
    now: () => clock.ms,
    ...(acts === null
      ? {}
      : { acts: { logins: [LOGIN], front: FRONT, ...acts } }),
  });
  cleanups.push(() => served.stop());
  return { socket, root, served, clock };
}

type Headers = Record<string, string | null>;

function headers(over: Headers): Record<string, string> {
  const all: Headers = {
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    "tailscale-user-login": "Me@Example.com",
    "tailscale-app-capabilities": GRANT,
    "x-forwarded-for": "100.64.0.9",
    ...over,
  };
  return Object.fromEntries(
    Object.entries(all).filter((e): e is [string, string] => e[1] !== null),
  );
}

function post(w: World, path: string, body: unknown, over: Headers = {}) {
  return fetch(`http://dashboard${path}`, {
    unix: w.socket,
    method: "POST",
    headers: headers(over),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const PLAN_BODY = {
  address: ADDRESS,
  verb: "answer",
  args: ["k", "--approve"],
};

function acts(w: World): ActLine[] {
  const read = readActs(actLogPath(w.root));
  expect(read.ok).toBe(true);
  return read.ok ? read.value.acts : [];
}

async function expectRefused(
  response: Response,
  w: World,
  code: string,
  status = 403,
) {
  expect(response.status).toBe(status);
  const body = (await response.json()) as { failure: { code: string } };
  expect(body.failure.code).toBe(code);
  const last = acts(w).at(-1);
  expect(last?.outcome).toBe("refused");
  expect(last?.code).toBe(code);
  expect(last?.exit).toBeNull();
}

describe("where the act route exists", () => {
  it("is absent on the socket when dashboard.acts is unset", async () => {
    const w = world(null);
    expect((await post(w, "/act/plan", PLAN_BODY)).status).toBe(405);
    expect((await post(w, "/act/send", { nonce: "n" })).status).toBe(405);
    const list = await fetch("http://dashboard/acts", { unix: w.socket });
    expect(list.status).toBe(404);
    expect(existsSync(actLogPath(w.root))).toBe(false);
  });

  it("is absent on the TCP address whatever the setting", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const base = new URL(w.served.url);
    const token = base.searchParams.get("token") ?? "";
    const at = (path: string) => `${base.origin}${path}?token=${token}`;
    const plan = await fetch(at("/act/plan"), {
      method: "POST",
      headers: headers({}),
      body: JSON.stringify(PLAN_BODY),
    });
    expect(plan.status).toBe(405);
    const list = await fetch(at("/acts"), { headers: headers({}) });
    expect(list.status).toBe(404);
    expect(fake.calls).toEqual([]);
  });
});

describe("a plan", () => {
  it("refuses every verb, since each runs jig send, and runs nothing", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    await expectRefused(
      await post(w, "/act/plan", PLAN_BODY),
      w,
      "verb-refused",
      501,
    );
    expect(acts(w).at(-1)?.reason).toContain("jig send");
    expect(fake.calls).toEqual([]);
  });
});

describe("the guard", () => {
  const cases: Array<[string, Headers, unknown, string]> = [
    [
      "another origin",
      { origin: "https://evil.example" },
      PLAN_BODY,
      "origin-refused",
    ],
    ["no origin", { origin: null }, PLAN_BODY, "origin-refused"],
    [
      "no Sec-Fetch-Site",
      { "sec-fetch-site": null },
      PLAN_BODY,
      "origin-refused",
    ],
    [
      "a cross-site fetch",
      { "sec-fetch-site": "cross-site" },
      PLAN_BODY,
      "origin-refused",
    ],
    ["a body that is not JSON", {}, "address=x", "body-refused"],
    ["a JSON body that is not an object", {}, "[1]", "body-refused"],
    [
      "a form's content type",
      { "content-type": "text/plain" },
      PLAN_BODY,
      "body-refused",
    ],
    [
      "a login not listed",
      { "tailscale-user-login": "other@example.com" },
      PLAN_BODY,
      "login-refused",
    ],
    ["no login", { "tailscale-user-login": null }, PLAN_BODY, "login-refused"],
    [
      "a listed login with no capability",
      { "tailscale-app-capabilities": null },
      PLAN_BODY,
      "login-refused",
    ],
    [
      "a listed login whose capability does not grant acts",
      {
        "tailscale-app-capabilities": JSON.stringify({
          "jig-harness.dev/cap/dashboard": [{ acts: false }],
        }),
      },
      PLAN_BODY,
      "login-refused",
    ],
  ];
  for (const [what, over, body, code] of cases)
    it(`refuses a plan with ${what} and logs the refusal`, async () => {
      const fake = fakeRunner();
      const w = world({ run: fake.run });
      await expectRefused(await post(w, "/act/plan", body, over), w, code);
      expect(fake.calls).toEqual([]);
    });

  it("refuses merge and a body that is too large", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plan = (body: unknown) => post(w, "/act/plan", body);
    await expectRefused(
      await plan({ address: ADDRESS, verb: "merge" }),
      w,
      "merge-refused",
    );
    expect(acts(w).at(-1)?.reason).toContain("terminal");
    await expectRefused(
      await post(
        w,
        "/act/plan",
        JSON.stringify({ ...PLAN_BODY, pad: "x".repeat(17_000) }),
      ),
      w,
      "body-too-large",
      413,
    );
    expect(fake.calls).toEqual([]);
  });

  it("answers GET /acts to a granted login alone, skipping a line that does not read", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    await post(w, "/act/plan", PLAN_BODY, { origin: null });
    appendFileSync(actLogPath(w.root), "not json\n");
    const list = (over: Headers) =>
      fetch("http://dashboard/acts", {
        unix: w.socket,
        headers: headers(over),
      });
    const granted = await list({});
    expect(granted.status).toBe(200);
    const body = (await granted.json()) as {
      value: { acts: ActLine[]; skipped: number };
    };
    expect(body.value.acts.map((a) => a.code)).toEqual(["origin-refused"]);
    expect(body.value.skipped).toBe(1);
    expect((await list({ "tailscale-app-capabilities": null })).status).toBe(
      403,
    );
    expect(
      (await list({ "tailscale-user-login": "x@example.com" })).status,
    ).toBe(403);
  });
});

