/**
 * The machine file's `dashboard` section (`machine-config.ts`): the address
 * the dashboard listens on, whether it demands its token, the host names a
 * tokenless front forwards under, the front's own address, the private
 * Unix socket the dashboard also listens on, and who may act through it.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { FRONT_RULES, shownFront } from "./dashboard-front.ts";
import type { ViewerScope } from "./dashboard-viewer-scope.ts";
import type { MachineConfig } from "./machine-config.ts";
import {
  isLoopback,
  type Listen,
  parseListen,
  socketPathProblem,
} from "./listen.ts";
import {
  type Checked,
  each,
  flag,
  invalid,
  only,
  text,
} from "../../shared/machine-file/values.ts";

const DASHBOARD_KEYS = [
  "listen",
  "require_token",
  "allowed_hosts",
  "front",
  "socket",
  "acts",
  "hub",
  "grants",
];

/** Where a hub-sourced dashboard reads `/feed` (`dashboard.hub`). */
export interface DashboardHub {
  /** Unix socket path of the hub's feed listener (`socket`). */
  socket?: string;
  /** Feed URL (`https://.../feed` or loopback `http://127.0.0.1:.../feed`). */
  url?: string;
  /** Path to the file holding `x-jig-front-secret` for a loopback `url`. */
  secretFile?: string;
  /** Default viewer identity for loopback requests when no front header is present. */
  viewer?: string;
}

/** The tailnet logins the act route on the private socket answers (`dashboard.acts`). */
export interface DashboardActs {
  /** Lower-cased, each once. */
  logins: string[];
}

/** The dashboard's address; `null` when the file names none. */
function dashboard(value: unknown): Checked<Listen | null> {
  if (value === undefined || value === null) return ok(null);
  if (!isMapping(value)) return invalid("dashboard must be a mapping");
  const known = only(value, DASHBOARD_KEYS, "dashboard");
  if (!known.ok) return known;
  if (value.listen === undefined || value.listen === null) return ok(null);
  const address = text(value.listen, "dashboard.listen");
  if (!address.ok) return address;
  const listen = parseListen(address.value);
  return listen.ok
    ? listen
    : invalid(`dashboard.listen: ${listen.failure.reason}`);
}

/** Whether the dashboard demands its token. Turning it off is accepted only where nothing but a front on this host can reach the port. */
function dashboardRequireToken(value: unknown): Checked<boolean> {
  const listen = dashboard(value);
  if (!listen.ok) return listen;
  const required = flag(
    isMapping(value) ? value.require_token : undefined,
    "dashboard.require_token",
    true,
  );
  if (!required.ok) return required;
  if (!required.value && (listen.value === null || !isLoopback(listen.value)))
    return invalid(
      "dashboard.require_token: false needs a loopback dashboard.listen (127.0.0.1 or ::1), since only a front on this host that authenticates the person may reach a page with no token",
    );
  return required;
}

/** The front host names a tokenless dashboard also answers to. */
function dashboardAllowedHosts(value: unknown): Checked<string[]> {
  const listed = isMapping(value) ? value.allowed_hosts : undefined;
  if (listed === undefined || listed === null) return ok([]);
  if (!Array.isArray(listed))
    return invalid("dashboard.allowed_hosts must be a list");
  const names = each(listed, (name, i) =>
    text(name, `dashboard.allowed_hosts[${i}]`),
  );
  if (!names.ok) return names;
  return ok(names.value.map((name) => name.toLowerCase()));
}

/**
 * The address a front publishes for a phone to open: an absolute `https:`
 * URL with no user name, password, query or fragment, and no escaped query
 * or parameter in its path, whose host is a name or a private address other
 * than loopback and link-local. It is printed in URL-canonical form, so it must not
 * carry a token anywhere. A name is taken as written: Jig never resolves it,
 * nor infers how far it reaches. Only a tokenless dashboard or one with a
 * private socket has a front to name.
 */
function dashboardFront(
  value: unknown,
  requireToken: boolean,
  hasSocket = false,
): Checked<string | null> {
  const given = isMapping(value) ? value.front : undefined;
  if (given === undefined || given === null) return ok(null);
  const address = text(given, "dashboard.front");
  if (!address.ok) return address;
  if (!URL.canParse(address.value))
    return invalid(
      "dashboard.front is not an absolute URL (its value is withheld, since it may hold a credential)",
    );
  const url = new URL(address.value);
  const refuse = (why: string) =>
    invalid(`dashboard.front: ${shownFront(url)} ${why}`);
  const broken = FRONT_RULES.find(([holds]) => !holds(url, address.value));
  if (broken !== undefined) return refuse(broken[1]);
  // The private socket answers without the token, so a front that targets it
  // may sit beside a dashboard whose loopback port still asks for one.
  if (requireToken && !hasSocket)
    return refuse(
      "needs dashboard.require_token: false (or dashboard.socket, which a front targets without a token), since a front's address carries no token and only a listener that asks for none answers it",
    );
  return ok(url.href);
}

/**
 * The private Unix socket the dashboard also listens on, for a front to
 * target: an absolute path short enough for a socket address, beside a
 * `dashboard.listen`, which the reader is configured and installed by.
 */
function dashboardSocket(
  value: unknown,
  listen: Listen | null,
): Checked<string | null> {
  const given = isMapping(value) ? value.socket : undefined;
  if (given === undefined || given === null) return ok(null);
  const path = text(given, "dashboard.socket");
  if (!path.ok) return path;
  const problem = socketPathProblem(path.value);
  if (problem !== null) return invalid(`dashboard.socket ${problem}`);
  if (listen === null)
    return invalid(
      "dashboard.socket needs dashboard.listen: the socket is a second listener beside the address",
    );
  return path;
}

/**
 * Who may act through the private socket (`dashboard.acts`): a mapping with
 * a nonempty `logins` list of tailnet logins, beside `dashboard.socket`,
 * the only listener the act route is on, and `dashboard.front`, the origin
 * an act must come from; `null`, and no act route, when the file names none.
 */
function dashboardActs(
  value: unknown,
  socket: string | null,
  front: string | null,
): Checked<DashboardActs | null> {
  const given = isMapping(value) ? value.acts : undefined;
  if (given === undefined || given === null) return ok(null);
  if (!isMapping(given))
    return invalid("dashboard.acts must be a mapping with a logins list");
  const known = only(given, ["logins"], "dashboard.acts");
  if (!known.ok) return known;
  if (!Array.isArray(given.logins) || given.logins.length === 0)
    return invalid(
      "dashboard.acts.logins must be a nonempty list of the tailnet logins that may act",
    );
  const logins = each(given.logins, (login, i) =>
    text(login, `dashboard.acts.logins[${i}]`),
  );
  if (!logins.ok) return logins;
  if (socket === null)
    return invalid(
      "dashboard.acts needs dashboard.socket: the act route is on the private socket alone",
    );
  if (front === null)
    return invalid(
      "dashboard.acts needs dashboard.front: an act is taken only from the front's own origin",
    );
  return ok({
    logins: [...new Set(logins.value.map((login) => login.toLowerCase()))],
  });
}

function expandPath(raw: string): string {
  return raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
}

function parseOptionalViewer(
  given: Record<string, unknown>,
): Checked<string | undefined> {
  if (given.viewer === undefined || given.viewer === null) return ok(undefined);
  const v = text(given.viewer, "dashboard.hub.viewer");
  return v.ok ? ok(v.value.trim().toLowerCase()) : v;
}

/** An `owner/name` repository, lower-cased, or null when `value` names none. */
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

function repoSlug(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return REPOSITORY.test(normalized) ? normalized : null;
}

function grantSlug(
  item: unknown,
  where: string,
  index: number,
): Checked<string> {
  if (typeof item !== "string")
    return invalid(`${where}[${index}] must be an owner/name repository`);
  const slug = repoSlug(item);
  return slug === null
    ? invalid(`${where}[${index}] must be an owner/name repository`)
    : ok(slug);
}

function grantRepositories(
  value: unknown,
  where: string,
): Checked<"all" | string[]> {
  if (value === "all") return ok("all");
  if (!Array.isArray(value))
    return invalid(
      `${where} must be 'all', a list of owner/name repositories, or a mapping`,
    );
  const slugs: string[] = [];
  for (const [index, item] of value.entries()) {
    const slug = grantSlug(item, where, index);
    if (!slug.ok) return slug;
    slugs.push(slug.value);
  }
  return ok([...new Set(slugs)].sort((a, b) => a.localeCompare(b)));
}

function grantFleet(
  fleet: unknown,
  repositories: "all" | string[],
  where: string,
): Checked<boolean | undefined> {
  if (fleet === undefined || fleet === null) return ok(undefined);
  if (typeof fleet !== "boolean")
    return invalid(`${where}.fleet must be true or false`);
  if (repositories !== "all" && fleet === true)
    return invalid(`${where}.fleet requires repositories: all`);
  return ok(fleet);
}

function mappingGrantScope(
  viewer: string,
  value: Record<string, unknown>,
  where: string,
): Checked<ViewerScope> {
  const known = only(value, ["repositories", "fleet"], where);
  if (!known.ok) return known;
  const repositories = grantRepositories(
    value.repositories,
    `${where}.repositories`,
  );
  if (!repositories.ok) return repositories;
  const fleet = grantFleet(value.fleet, repositories.value, where);
  if (!fleet.ok) return fleet;
  return ok({
    viewer,
    repositories: repositories.value,
    ...(fleet.value === undefined ? {} : { fleetResources: fleet.value }),
  });
}

function grantScope(
  rawViewer: string,
  value: unknown,
  where: string,
): Checked<ViewerScope> {
  const viewer = rawViewer.trim().toLowerCase();
  if (viewer === "")
    return invalid(`${where} viewer identity must be non-empty`);
  if (isMapping(value)) return mappingGrantScope(viewer, value, where);
  const repositories = grantRepositories(value, where);
  return repositories.ok
    ? ok({ viewer, repositories: repositories.value })
    : repositories;
}

/**
 * `dashboard.grants`: each viewer identity and the repositories (`all` or
 * slugs) and machine/fleet visibility (`fleet`) its local dashboard answers.
 * Absent leaves the local dashboard unfiltered (the owner view).
 */
function parseDashboardGrants(
  value: unknown,
): Checked<ViewerScope[] | undefined> {
  const given = isMapping(value) ? value.grants : undefined;
  if (given === undefined || given === null) return ok(undefined);
  if (!isMapping(given))
    return invalid(
      "dashboard.grants must map each viewer identity to 'all', a list of owner/name repositories, or {repositories, fleet}",
    );
  const byViewer = new Map<string, ViewerScope>();
  for (const [rawViewer, rawValue] of Object.entries(given)) {
    const parsed = grantScope(
      rawViewer,
      rawValue,
      `dashboard.grants.${rawViewer}`,
    );
    if (!parsed.ok) return parsed;
    if (byViewer.has(parsed.value.viewer))
      return invalid(
        `dashboard.grants names viewer ${parsed.value.viewer} more than once`,
      );
    byViewer.set(parsed.value.viewer, parsed.value);
  }
  return ok(
    [...byViewer.values()].sort((a, b) => a.viewer.localeCompare(b.viewer)),
  );
}

function parseHubSocket(
  given: Record<string, unknown>,
  viewer: string | undefined,
): Checked<DashboardHub> {
  if (given.secret_file !== undefined && given.secret_file !== null)
    return invalid(
      "dashboard.hub.secret_file goes with dashboard.hub.url, not socket",
    );
  const sock = text(given.socket, "dashboard.hub.socket");
  if (!sock.ok) return sock;
  const expanded = expandPath(sock.value);
  const problem = socketPathProblem(expanded);
  if (problem !== null) return invalid(`dashboard.hub.socket ${problem}`);
  return ok({
    socket: expanded,
    ...(viewer === undefined ? {} : { viewer }),
  });
}

function validateHubUrl(raw: string): Checked<URL> {
  if (raw.includes("?") || raw.includes("#"))
    return invalid(
      "dashboard.hub.url must not carry credentials, query parameters or a fragment",
    );
  if (!URL.canParse(raw))
    return invalid("dashboard.hub.url must be an absolute URL");
  const parsed = new URL(raw);
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    return invalid(
      "dashboard.hub.url must not carry credentials, query parameters or a fragment",
    );
  if (parsed.protocol === "https:") return ok(parsed);
  if (parsed.protocol !== "http:")
    return invalid("dashboard.hub.url must use https (or loopback http)");
  const port = parsed.port === "" ? 80 : Number(parsed.port);
  if (!isLoopback({ host: parsed.hostname.replace(/^\[|\]$/g, ""), port }))
    return invalid(
      "dashboard.hub.url allows plain http only on a loopback address; use https over a private network",
    );
  return ok(parsed);
}

function parseHubUrl(
  given: Record<string, unknown>,
  viewer: string | undefined,
): Checked<DashboardHub> {
  const rawUrl = text(given.url, "dashboard.hub.url");
  if (!rawUrl.ok) return rawUrl;
  const parsed = validateHubUrl(rawUrl.value);
  if (!parsed.ok) return parsed;
  let secretFile: string | undefined;
  if (given.secret_file !== undefined && given.secret_file !== null) {
    const sf = text(given.secret_file, "dashboard.hub.secret_file");
    if (!sf.ok) return sf;
    secretFile = expandPath(sf.value);
  }
  return ok({
    url: parsed.value.href,
    ...(secretFile === undefined ? {} : { secretFile }),
    ...(viewer === undefined ? {} : { viewer }),
  });
}

/**
 * The hub feed source (`dashboard.hub`): either `socket` (the hub's feed Unix
 * socket) or `url` (`https:` or loopback `http:`), with optional `secret_file`
 * (for a loopback port) and `viewer` (for loopback requests without a front).
 */
function dashboardHub(
  value: unknown,
  acts: DashboardActs | null,
  requireToken: boolean,
): Checked<DashboardHub | null> {
  const given = isMapping(value) ? value.hub : undefined;
  if (given === undefined || given === null) return ok(null);
  if (!isMapping(given))
    return invalid("dashboard.hub must be a mapping with socket or url");
  const known = only(
    given,
    ["socket", "url", "secret_file", "viewer"],
    "dashboard.hub",
  );
  if (!known.ok) return known;
  if (acts !== null)
    return invalid(
      "dashboard.acts cannot be combined with dashboard.hub: a hub dashboard stays read-only on the server",
    );
  const hasSocket = given.socket !== undefined && given.socket !== null;
  const hasUrl = given.url !== undefined && given.url !== null;
  if (hasSocket === hasUrl)
    return invalid("dashboard.hub needs exactly one of socket or url");
  const viewer = parseOptionalViewer(given);
  if (!viewer.ok) return viewer;
  if (viewer.value !== undefined && !requireToken)
    return invalid(
      "dashboard.hub.viewer requires dashboard.require_token: true; use dashboard.socket for per-viewer front access",
    );
  return hasSocket
    ? parseHubSocket(given, viewer.value)
    : parseHubUrl(given, viewer.value);
}

/** The dashboard's address, token rule, front host names, front address, private socket, act logins and optional hub source. */
export function dashboardSettings(
  value: unknown,
): Checked<
  Pick<
    MachineConfig,
    | "dashboardListen"
    | "dashboardRequireToken"
    | "dashboardAllowedHosts"
    | "dashboardFront"
    | "dashboardSocket"
    | "dashboardActs"
    | "dashboardHub"
    | "dashboardViewerGrants"
  >
> {
  const listen = dashboard(value);
  if (!listen.ok) return listen;
  const requireToken = dashboardRequireToken(value);
  if (!requireToken.ok) return requireToken;
  const allowedHosts = dashboardAllowedHosts(value);
  if (!allowedHosts.ok) return allowedHosts;
  const socket = dashboardSocket(value, listen.value);
  if (!socket.ok) return socket;
  const front = dashboardFront(
    value,
    requireToken.value,
    socket.value !== null,
  );
  if (!front.ok) return front;
  const acts = dashboardActs(value, socket.value, front.value);
  if (!acts.ok) return acts;
  const hub = dashboardHub(value, acts.value, requireToken.value);
  if (!hub.ok) return hub;
  const grants = parseDashboardGrants(value);
  if (!grants.ok) return grants;
  if (grants.value !== undefined && hub.value !== null)
    return invalid(
      "dashboard.grants applies to the local dashboard; a hub dashboard filters by the hub's feed.grants instead",
    );
  return ok({
    dashboardListen: listen.value,
    dashboardRequireToken: requireToken.value,
    dashboardAllowedHosts: allowedHosts.value,
    dashboardFront: front.value,
    dashboardSocket: socket.value,
    dashboardActs: acts.value,
    ...(hub.value === null ? {} : { dashboardHub: hub.value }),
    ...(grants.value === undefined
      ? {}
      : { dashboardViewerGrants: grants.value }),
  });
}
