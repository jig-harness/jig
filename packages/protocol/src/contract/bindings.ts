// Scope: which clients the hosted hub contract generates a binding for, and
// which registry routes each one may use. The registry names a route's
// listener and direction but not which client sends it, so this module says
// that once; the generator derives every binding's routes from it and refuses
// a binding that reaches past its boundary (packages/README.md).

/** A client the contract generates a separate binding for. */
export type BindingName =
  | "browser"
  | "host"
  | "integration"
  | "cli"
  | "mcp"
  | "worker"
  | "admin";

/** Which registry routes one binding may use. */
export interface BindingDeclaration {
  readonly name: BindingName;
  /** One line on who uses the binding. */
  readonly client: string;
  /** The listeners (registry audiences) its routes may be served on. */
  readonly listeners: readonly string[];
  /** The directions its routes may have. */
  readonly directions: readonly string[];
  /** `only`: the routes are MCP tools; `never`: no route is an MCP tool. */
  readonly mcp: "only" | "never";
  /** When set, only these operations are in the binding. */
  readonly operations?: readonly string[];
  /** Operations left out even when the rules above admit them. */
  readonly exclude?: readonly string[];
  /** Listeners this binding must never reach: the generator refuses one that does. */
  readonly forbiddenListeners: readonly string[];
}

/** The listeners only an enrolled host, the server or a local process reach. */
const PRIVILEGED = ["host", "local", "webhooks", "internal", "outbound"];

/** The intake an integration runtime reports; a dispatcher never sends it. */
const INTAKE = ["OP-SRC-05", "OP-SRC-06", "OP-SRC-07", "OP-SRC-08"];

export const BINDINGS: readonly BindingDeclaration[] = [
  {
    name: "browser",
    client: "The dashboard in a browser, on the viewer and sign-in listeners.",
    listeners: ["feed", "auth"],
    directions: ["client-to-hub", "hub-to-client"],
    mcp: "never",
    forbiddenListeners: PRIVILEGED,
  },
  {
    name: "host",
    client:
      "A dispatcher on an enrolled execution host, on the host listener: identity, work, leases, duties and effects.",
    listeners: ["host"],
    directions: ["client-to-hub", "hub-to-client"],
    mcp: "never",
    exclude: INTAKE,
    forbiddenListeners: ["feed", "auth", "local", "webhooks", "internal"],
  },
  {
    name: "integration",
    client:
      "The private integration runtime, on the host listener: its enrollment and the source intake it reports.",
    listeners: ["host"],
    directions: ["client-to-hub"],
    mcp: "never",
    operations: [
      "OP-ID-01",
      "OP-ID-02",
      "OP-ID-04",
      "OP-ID-05",
      "OP-ID-06",
      "OP-ID-07",
      "OP-ID-08",
      "OP-ID-12",
      ...INTAKE,
    ],
    forbiddenListeners: ["feed", "auth", "local", "webhooks", "internal"],
  },
  {
    name: "cli",
    client: "The `jig hub` command line, on the viewer listener.",
    exclude: ["OP-VIEW-19", "OP-VIEW-20"],
    listeners: ["feed"],
    directions: ["client-to-hub", "hub-to-client"],
    mcp: "never",
    forbiddenListeners: PRIVILEGED,
  },
  {
    name: "mcp",
    client: "A private Model Context Protocol tool client, through `/mcp`.",
    listeners: ["feed"],
    directions: ["client-to-hub"],
    mcp: "only",
    forbiddenListeners: PRIVILEGED,
  },
  {
    name: "worker",
    client:
      "The dispatcher and the local worker it launches, over the worker's standard input and output.",
    listeners: ["local"],
    directions: ["dispatcher-to-worker", "worker-to-dispatcher"],
    mcp: "never",
    forbiddenListeners: ["host", "feed", "auth", "webhooks", "internal"],
  },
  {
    name: "admin",
    client:
      "The hub server's own administration commands, run by its operator on the server's local administration channel.",
    listeners: ["local"],
    directions: ["admin-cli-to-hub"],
    mcp: "never",
    forbiddenListeners: ["host", "feed", "auth", "webhooks", "internal"],
  },
];

/** The listeners a viewer's capabilities apply on. */
export const VIEWER_LISTENERS: readonly string[] = ["feed", "auth"];

/**
 * The viewer capabilities a route needs on a viewer listener, any one of
 * them (`viewerCapability` in the common schema), as the catalog's
 * permissions state them. A binding refuses the call before sending when the
 * hub's hello granted none of them. An enrolled host's call to the same
 * operation (`health.check` on `host`) needs none.
 */
export const REQUIRED_CAPABILITIES: Readonly<
  Record<string, readonly string[]>
> = {
  "OP-ID-12": ["health.read"],
  "OP-VIEW-02": ["work.read"],
  "OP-VIEW-03": ["work.read"],
  "OP-VIEW-04": ["work.read"],
  "OP-VIEW-05": ["work.read"],
  "OP-VIEW-07": ["fleet.read"],
  "OP-VIEW-08": ["work.read"],
  "OP-VIEW-09": ["work.operate"],
  "OP-VIEW-10": ["work.operate"],
  "OP-VIEW-11": ["work.operate"],
  "OP-VIEW-12": ["work.operate"],
  "OP-VIEW-13": ["work.read"],
  "OP-VIEW-15": ["health.read", "fleet.read"],
  "OP-VIEW-19": ["work.operate"],
  "OP-VIEW-20": ["work.read"],
};

/**
 * Operations that name a schema without a message kind, and why no binding
 * carries it. The generator refuses any other such schema on a client's
 * listener, so a message is never left out unnoticed.
 */
export const UNBOUND: Readonly<Record<string, string>> = {
  "OP-VIEW-06":
    "`watchRecord` is the line `jig hub watch` prints to its own output, not a message on the wire; the command reads the feed through `viewer.snapshot` and `viewer.changes`.",
  "OP-VIEW-16":
    "Designed, not served: the build that adds its handler names its message kinds, which binds it for the browser.",
  "OP-VIEW-17":
    "Designed, not served: the build that adds its handler names its message kinds, which binds it for the browser.",
  "OP-VIEW-18":
    "Designed, not served: the build that adds its handler names its message kinds, which binds it for the browser.",
  "OP-WORK-11":
    "Designed, not served: the build that adds the merge check names its message kinds, which binds it for the worker.",
};
