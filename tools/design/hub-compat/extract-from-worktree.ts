#!/usr/bin/env bun
// Scope: helper spawned by `record.ts --commit <rev>` to extract a hub-machine
// contract snapshot from a detached git worktree at an arbitrary commit.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { isRecord } from "../../../lib/record.ts";
import type { RouteBinding } from "../../../packages/protocol/src/contract/binding-runtime.ts";
import type {
  ContractDocument,
  Registry,
} from "../../../packages/protocol/src/contract/index.ts";
import {
  HOST_BESIDE_ROUTES,
  HOST_HELLO_V2_SPEC,
} from "../../../packages/protocol/src/host-beside-routes.ts";
import { collectKnownHeadersFromRoot } from "./headers.ts";
import { buildSnapshotFromSources } from "./snapshot.ts";
import { HubCompatError, type SnapshotKind } from "./types.ts";

const USAGE =
  "usage: bun tools/design/hub-compat/extract-from-worktree.ts --worktree <dir> --id <id> --kind <kind> --commit <sha> --date <YYYY-MM-DD>";

/**
 * Exact SHA-256 digests of the three host-beside source files at commits
 * predating `host-beside-routes.ts` (such as baseline `5f77882da9`). Verified
 * before reusing the schema-exported equivalent definitions.
 */
const PRE_EXPORT_HOST_BESIDE_SHA256: Readonly<Record<string, string>> = {
  "packages/protocol/src/sent-text.ts":
    "b49ed60a2f24a855f0cd696a32f80797db08e12f3271af59284aff3012ac3495",
  "packages/protocol/src/jira-claim.ts":
    "c914f3eaf73c90de1041a1cc20f015645c68fb3380fb916ad5fad83a5a092aee",
  "packages/protocol/src/rolling-upgrade/host-messages.ts":
    "c03279ae96d117c689f2abc31a34c947fe6cf8c4f5571dc75229eebdb6a1bd18",
};

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function importFrom(
  wt: string,
  rel: string,
): Promise<Record<string, unknown>> {
  const full = join(wt, rel);
  return (await import(pathToFileURL(full).href)) as Record<string, unknown>;
}

async function loadHostBeside(wt: string): Promise<{
  routes: readonly RouteBinding[];
  helloV2: {
    installedSchema: () => Record<string, unknown>;
    rolloutSchema: () => Record<string, unknown>;
  };
}> {
  const rel = "packages/protocol/src/host-beside-routes.ts";
  if (existsSync(join(wt, rel))) {
    const mod = await importFrom(wt, rel);
    return {
      routes: mod.HOST_BESIDE_ROUTES as readonly RouteBinding[],
      helloV2: mod.HOST_HELLO_V2_SPEC as {
        installedSchema: () => Record<string, unknown>;
        rolloutSchema: () => Record<string, unknown>;
      },
    };
  }
  for (const [file, expected] of Object.entries(
    PRE_EXPORT_HOST_BESIDE_SHA256,
  )) {
    const full = join(wt, file);
    if (!existsSync(full)) {
      throw new HubCompatError(`historical commit lacks ${file} and ${rel}`);
    }
    const actual = sha256File(full);
    if (actual !== expected) {
      throw new HubCompatError(
        `historical commit ${file} digest ${actual} differs from verified baseline ${expected}; cannot safely infer host-beside schemas`,
      );
    }
  }
  return {
    routes: HOST_BESIDE_ROUTES,
    helloV2: {
      installedSchema: HOST_HELLO_V2_SPEC.installedSchema,
      rolloutSchema: HOST_HELLO_V2_SPEC.rolloutSchema,
    },
  };
}

async function loadSignInCapabilities(wt: string): Promise<readonly string[]> {
  const optInRel = "packages/protocol/src/contract/opt-in.ts";
  if (!existsSync(join(wt, optInRel))) {
    const entryPath = join(wt, "packages/protocol/src/contract/entry.ts");
    if (!existsSync(entryPath)) {
      throw new HubCompatError(
        `historical commit lacks both opt-in.ts and ${entryPath}`,
      );
    }
    return [];
  }
  const optInMod = await importFrom(wt, optInRel);
  return Array.isArray(optInMod.SIGN_IN_CAPABILITIES)
    ? (optInMod.SIGN_IN_CAPABILITIES as readonly string[])
    : [];
}

async function loadGateSources(wt: string): Promise<{
  signInCapabilities: readonly string[];
  knownHeaders: readonly string[];
}> {
  const signInCapabilities = await loadSignInCapabilities(wt);
  const knownHeaders = collectKnownHeadersFromRoot(wt);
  return { signInCapabilities, knownHeaders };
}

function requireRouteMap(
  mod: Record<string, unknown>,
  exportName: string,
): RouteBinding[] {
  const value = mod[exportName];
  if (!isRecord(value)) {
    throw new HubCompatError(
      `packages/protocol/src/token-calls.ts is missing required export ${exportName}`,
    );
  }
  return Object.values(value) as RouteBinding[];
}

function parseWorktreeArgs():
  | {
      worktree: string;
      id: string;
      kind: SnapshotKind;
      commit: string;
      date: string;
    }
  | undefined {
  const { values } = strictOptions(
    {
      args: process.argv.slice(2),
      options: {
        worktree: { type: "string" },
        id: { type: "string" },
        kind: { type: "string" },
        commit: { type: "string" },
        date: { type: "string" },
      },
    },
    USAGE,
  );
  if (
    !values.worktree ||
    !values.id ||
    !values.kind ||
    !values.commit ||
    !values.date
  ) {
    console.error(USAGE);
    return undefined;
  }
  return {
    worktree: resolve(values.worktree),
    id: values.id,
    kind: values.kind as SnapshotKind,
    commit: values.commit,
    date: values.date,
  };
}

async function main(): Promise<number> {
  const args = parseWorktreeArgs();
  if (args === undefined) return 2;
  const wt = args.worktree;
  const contractMod = await importFrom(
    wt,
    "packages/protocol/src/contract/index.ts",
  );
  const tokenCallsMod = await importFrom(
    wt,
    "packages/protocol/src/token-calls.ts",
  );
  const hostBeside = await loadHostBeside(wt);
  const gateSources = await loadGateSources(wt);
  const besideRoutes = requireRouteMap(tokenCallsMod, "BESIDE_ROUTES");
  const tokenOnlyRoutes = requireRouteMap(tokenCallsMod, "TOKEN_ONLY_ROUTES");
  const snapshot = buildSnapshotFromSources(
    {
      id: args.id,
      kind: args.kind,
      commit: args.commit,
      releasedAt: args.date,
    },
    contractMod.DOCUMENTS as readonly ContractDocument[],
    contractMod.registry as Registry,
    [...besideRoutes, ...tokenOnlyRoutes],
    hostBeside.routes,
    hostBeside.helloV2,
    gateSources,
  );
  process.stdout.write(`${JSON.stringify(snapshot)}\n`);
  return 0;
}

if (import.meta.main) cli(main);
