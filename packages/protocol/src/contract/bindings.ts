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
  | "worker";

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
    client:
      "The command line: `jig hub` on the viewer listener, and the hub server's own administration commands.",
    listeners: ["feed", "local"],
    directions: ["client-to-hub", "hub-to-client", "admin-cli-to-hub"],
    mcp: "never",
    forbiddenListeners: ["host", "auth", "webhooks", "internal"],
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
];

/**
 * The viewer capability a route needs (`viewerCapability` in the common
 * schema): the operator mutations need `work.operate`. A binding refuses the
 * call before sending when the hub's hello did not grant it.
 */
export const REQUIRED_CAPABILITIES: Readonly<Record<string, string>> = {
  "OP-VIEW-09": "work.operate",
  "OP-VIEW-10": "work.operate",
  "OP-VIEW-11": "work.operate",
  "OP-VIEW-12": "work.operate",
};
