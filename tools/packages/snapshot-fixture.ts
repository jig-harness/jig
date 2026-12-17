// Scope: in-memory snapshots for the selection and reconciliation tests: the
// stand-in workspace's shape (a protocol and its consumers, one obligation,
// one catalog area per package) that each test then edits.
import type { PackageInfo, Snapshot } from "./boundaries.ts";

const CONSUMERS = ["harness", "hub", "app", "dispatcher", "integration"];

function pkg(name: string): PackageInfo {
  const consumer = CONSUMERS.includes(name);
  return {
    name: `@jig/${name}`,
    dir: `packages/${name}`,
    deps: consumer ? ["@jig/protocol"] : [],
    tasks: consumer
      ? [
          "typecheck",
          "build",
          "install-test",
          ...(name === "dispatcher" ? (["replay"] as const) : []),
        ]
      : ["generate", "typecheck"],
    npmDeps: [],
    scripts: [],
  };
}

/** The handler the one obligation maps. */
export const HANDLER = "packages/dispatcher/src/handlers/route-work-order.ts";

/** A snapshot of the workspace; edit the returned value to make a candidate. */
export function workspace(): Snapshot {
  const names = ["protocol", ...CONSUMERS];
  return {
    map: {
      lines: {
        harness: { tagPrefix: "harness-v", packages: ["@jig/harness"] },
        hub: {
          tagPrefix: "hub-v",
          packages: [
            "@jig/hub",
            "@jig/app",
            "@jig/dispatcher",
            "@jig/integration",
          ],
        },
        internal: { tagPrefix: null, packages: ["@jig/protocol"] },
      },
      obligations: [
        {
          id: "dispatcher.route-work-order",
          handler: HANDLER,
          package: "@jig/dispatcher",
          evidence: "replay",
        },
      ],
      retirements: [],
      taskRetirements: [],
    },
    packages: names.map(pkg),
    areas: Object.fromEntries([
      ...names.map((n) => [
        `package-${n}`,
        {
          paths: [`packages/${n}/**`],
          workspace: [`packages/${n}`],
          impliedBy: n === "protocol" ? [] : ["package-protocol"],
        },
      ]),
      ["tools", { paths: ["tools/**"], workspace: [], impliedBy: [] }],
    ]),
    files: [
      HANDLER,
      "packages/boundaries.json",
      ...names.map((n) => `packages/${n}/package.json`),
    ],
  };
}
