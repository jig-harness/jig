import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { failureFields } from "../../../../plugin/shared/errors.ts";
import { log } from "../../../../plugin/shared/log.ts";
import {
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";
import {
  type ConfigurationCode,
  gcConfiguration,
  boundDeclaration,
  type Declaration,
  type MachineConfig,
  type RepositoryEntry,
} from "./config.ts";
import { canonicalPath, cloneCheckouts, primaryCheckout } from "./checkout.ts";
import { orcaCommand } from "../../../../plugin/shared/orca.ts";
import { baseDeclaration } from "./git.ts";
import { orcaTerminalsKind } from "./kinds/orca-terminals.ts";
import { pruneCommandKind } from "./kinds/prune-command.ts";
import { receiptsKind } from "./kinds/receipts.ts";
import { stateRoot } from "./receipts.ts";
import { scratchKind } from "./kinds/scratch.ts";
import { toolStateKind } from "./kinds/tool-state.ts";
import { worktreesKind } from "./kinds/worktrees.ts";
import type { CollectionKind, KindName } from "./types.ts";
import {
  confirmedVerifiedFiles,
  type VerifiedFiles,
} from "../shared/gc-verified-files.ts";

function finding(
  repository: string,
  reason: string,
  name: KindName,
  declaration: string,
  unavailable = false,
): CollectionKind {
  return {
    name,
    repository,
    declaration,
    inventory: async () =>
      unavailable
        ? failed("unavailable", reason)
        : ok([{ id: "registration" }]),
    prove: async () => ({ state: "finding", reason }),
    collect: async () => ({ outcome: "refused", reason }),
    describe: (resource) => resource.id,
    exclusive: (body) => body(),
  };
}
function repositoryKinds(
  repository: string,
  declaration: Declaration,
  source: string,
  machine: MachineConfig,
  collecting: boolean,
  policy?: { remote: string; base: string },
  verifiedFiles?: VerifiedFiles,
): CollectionKind[] {
  return declaration.kinds
    .filter((name) => !machine.disabled.includes(name))
    .flatMap((name): CollectionKind | CollectionKind[] => {
      const days = machine.idle_days[name] ?? 7;
      if (name === "scratch")
        return scratchKind(
          repository,
          declaration.scratch_prefixes,
          source,
          days,
          undefined,
          // A report run reads the page the next collecting run will start
          // from, and leaves the cursor where it is.
          { advance: collecting },
        );
      if (name === "tool-state") return toolStateKind(repository, source, days);
      if (name === "prune-command")
        return declaration.prune_command === undefined
          ? []
          : pruneCommandKind(repository, source, declaration.prune_command);
      return worktreesKind(
        repository,
        declaration.worktree_roots,
        source,
        days,
        policy,
        machineOrca(machine),
        { root: stateRoot(), maxBytes: machine.archive_max_bytes },
        declaration.regenerable_paths,
        verifiedFiles,
        machine.verifier_roots,
        declaration.inactive_worktree_roots,
      );
    });
}
/**
 * Orca's command as the machine entry names it. The environment never names
 * it here, an Orca terminal's included: it cannot widen deletion authority.
 */
function machineOrca(machine: MachineConfig): string | undefined {
  return orcaCommand({}, process.platform, machine.orca?.command) ?? undefined;
}
type Entry = RepositoryEntry | { path: string };
interface PlanOptions {
  collect: boolean;
  repository?: string;
  kind?: KindName;
}
/** A refused configuration, which stops the whole run (exit 2). */
type Refused = { ok: false; failure: Failure<"configuration"> };
function refusedConfiguration(outcome: {
  ok: false;
  failure: Failure;
}): outcome is Refused {
  return outcome.failure.code === "configuration";
}
async function confirmedPlan(
  entry: RepositoryEntry,
  name: KindName,
  machine: MachineConfig,
): Promise<Outcome<CollectionKind[]>> {
  const kinds: CollectionKind[] = [];

  const current = await baseDeclaration(entry);
  if (!current.ok) return current;
  const { declaration, widened } = boundDeclaration(
    current.value.declaration,
    entry.bounds,
  );
  if (widened)
    kinds.push(
      finding(
        entry.path,
        "base declaration exceeds installed bounds; reinstall to confirm the widened authority",
        name,
        current.value.source,
      ),
    );
  kinds.push(
    ...repositoryKinds(
      entry.path,
      declaration,
      current.value.source,
      machine,
      true,
      {
        remote: entry.remote,
        base: entry.base_branch,
      },
      confirmedVerifiedFiles(
        current.value.declaration.verified_files,
        entry.bounds.verified_files,
      ),
    ),
  );
  return ok(kinds);
}
async function checkoutPlan(
  entry: Entry,
  machine: MachineConfig,
): Promise<Outcome<CollectionKind[]>> {
  const current = gcConfiguration(entry.path);
  if (!current.ok) return current;
  const checkoutFiles = current.value.declaration.verified_files;
  const installedFiles =
    "bounds" in entry ? entry.bounds.verified_files : undefined;
  let verified = confirmedVerifiedFiles(checkoutFiles, installedFiles);
  let source = `${entry.path}/.config/jig.yaml (checkout; report only)`;
  if ("bounds" in entry && verified.size > 0) {
    const trusted = await baseDeclaration(entry);
    // Keep paths protected even when the trusted source cannot be read.
    const trustedFiles = trusted.ok
      ? trusted.value.declaration.verified_files
      : undefined;
    source += trusted.ok
      ? `; verified files from ${trusted.value.source}`
      : `; verifier declarations unavailable (${trusted.failure.code})`;
    verified = new Map([
      ...confirmedVerifiedFiles(checkoutFiles),
      ...confirmedVerifiedFiles(trustedFiles, installedFiles),
    ]);
  }
  return ok(
    repositoryKinds(
      entry.path,
      current.value.declaration,
      source,
      machine,
      false,
      undefined,
      verified,
    ),
  );
}
/**
 * The kinds one entry plans. A repository whose declaration cannot be read
 * plans one failed inventory naming why; a refused declaration fails the
 * whole plan.
 */
async function entryPlan(
  entry: Entry,
  options: PlanOptions,
  machine: MachineConfig,
): Promise<Outcome<CollectionKind[], "configuration">> {
  const name = options.kind ?? "worktrees";
  if (options.collect && !("bounds" in entry))
    return ok([
      finding(
        entry.path,
        "repository has no confirmed machine entry; run gc install",
        name,
        "none",
      ),
    ]);
  let planned: Outcome<CollectionKind[]>;
  try {
    planned =
      options.collect && "bounds" in entry
        ? await confirmedPlan(entry, name, machine)
        : await checkoutPlan(entry, machine);
  } catch (error) {
    log.error(
      "gc caught a failure planning a repository",
      failureFields(error),
    );
    planned = failed(
      "thrown",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  if (planned.ok) return planned;
  if (refusedConfiguration(planned)) return planned;
  return ok([
    finding(entry.path, planned.failure.reason, name, "unavailable", true),
  ]);
}
/**
 * Whether `path` is confirmed to hold no `.git`: only a lookup that reports
 * the entry or a parent missing proves it. A `.git` that cannot be read (a
 * denied search permission, a dangling link) is a checkout whose identity is
 * unknown, not an absent one.
 */
function holdsNoGit(path: string): boolean {
  try {
    lstatSync(join(path, ".git"));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}
/**
 * The entries `--repo` selects, or why its clone cannot be identified. The
 * entry names the clone's primary checkout; collecting from a linked worktree
 * of it selects that entry. A report reads the selected checkout's own
 * declaration instead. A path holding no `.git`, or a directory inside a
 * checkout, is no checkout and selects no entry; a checkout Git fails to
 * read leaves its clone unidentified, an unverified inventory rather than a
 * missing entry.
 */
async function selection(
  selected: string,
  collect: boolean,
  machine: MachineConfig,
): Promise<Entry[] | string> {
  const matching = (path: string) =>
    machine.repositories.filter(
      (entry) => canonicalPath(entry.path) === canonicalPath(path),
    );
  const own = matching(selected);
  if (own.length > 0) return own;
  if (!collect) return [{ path: selected }];
  let checkouts: Awaited<ReturnType<typeof cloneCheckouts>>;
  try {
    checkouts = await cloneCheckouts(selected);
  } catch (error) {
    checkouts = failed(
      "git-failed",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  if (checkouts.ok) {
    const primary = matching(primaryCheckout(selected, checkouts.value));
    return primary.length > 0 ? primary : [{ path: selected }];
  }
  if (checkouts.failure.code === "not-a-checkout" || holdsNoGit(selected))
    return [{ path: selected }];
  return `Cannot identify the clone at ${selected}: ${checkouts.failure.reason}`;
}
/** The kinds the selected entries plan, in their order; the first refused declaration fails them all. */
async function entriesPlan(
  entries: Entry[],
  options: PlanOptions,
  machine: MachineConfig,
): Promise<Outcome<CollectionKind[], "configuration">> {
  const kinds: CollectionKind[] = [];
  for (const entry of entries) {
    const planned = await entryPlan(entry, options, machine);
    if (!planned.ok) return planned;
    kinds.push(...planned.value);
  }
  return ok(kinds);
}
/** The machine-wide kinds, which no single repository selects. */
function machineKinds(machine: MachineConfig): CollectionKind[] {
  const kinds: CollectionKind[] = [];
  if (machine.receipts && !machine.disabled.includes("receipts"))
    kinds.push(receiptsKind(machine.receipts_days));
  const orca = machineOrca(machine);
  if (
    orca !== undefined &&
    machine.orca !== undefined &&
    !machine.disabled.includes("orca-terminals")
  )
    kinds.push(orcaTerminalsKind(orca, machine.orca.terminal_idle_hours));
  return kinds;
}
/**
 * The kinds a run evaluates, or why it plans none: the machine's
 * configuration cannot be read, or a repository's declaration is refused.
 */
export async function collectionPlan(options: {
  collect: boolean;
  repository?: string;
  kind?: KindName;
}): Promise<Outcome<CollectionKind[], ConfigurationCode>> {
  const configuration = gcConfiguration(process.cwd(), null);
  if (!configuration.ok) return configuration;
  const { machine } = configuration.value;
  const selected = options.repository ? resolve(options.repository) : undefined;
  // Machine kinds are machine-local: planning them must not fetch any base.
  const chosen =
    options.kind === "receipts" || options.kind === "orca-terminals"
      ? []
      : selected
        ? await selection(selected, options.collect, machine)
        : machine.repositories;
  const kinds: CollectionKind[] = [];
  if (typeof chosen === "string")
    kinds.push(
      finding(
        selected ?? "",
        chosen,
        options.kind ?? "worktrees",
        "unavailable",
        true,
      ),
    );
  else {
    const planned = await entriesPlan(chosen, options, machine);
    if (!planned.ok) return planned;
    kinds.push(...planned.value);
  }
  if (!selected) kinds.push(...machineKinds(machine));
  // Worktrees run first, so what a later kind's failure or time cannot
  // reach, the worktrees' collection has already done.
  const wanted = kinds.filter(
    (kind) => !options.kind || kind.name === options.kind,
  );
  return ok([
    ...wanted.filter((kind) => kind.name === "worktrees"),
    ...wanted.filter((kind) => kind.name !== "worktrees"),
  ]);
}
