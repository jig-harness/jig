// Scope: the half of `bind-source … to-registry` that runs in the operator's
// own command: it writes the versions a registry lacks, with a token that may
// write there. The running Hub never sees that token. The Hub makes the
// registry the one answer first, so a command that ends anywhere is completed
// by running it again.
import { randomUUID } from "node:crypto";
import { createRegistryApi } from "../adapters/sources/registry-api.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { isRefusal } from "../core/source-bindings/refusals.ts";
import type { CarryOver } from "./registry-moves.ts";
import { governance, KEYS, namedRegistries } from "./sources.ts";
import { registryApis } from "./source-owners.ts";
import {
  namedRegistryId,
  readToken,
  type SourcesConfig,
} from "./sources-config.ts";

export type Answer<Value = unknown> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly code: string; readonly reason: string };

const unwritten = (reason: string): Answer => ({
  ok: false,
  code: "registry-not-written",
  reason: `${reason}. The registry decides from now on, and the Hub works nothing it does not bind. Correct this and run the command again`,
});

/** Write what the registry lacks. Answers why it could not, if it could not. */
async function writeMissing(
  config: SourcesConfig,
  tokenFile: string,
  { histories, registry: read }: CarryOver,
): Promise<string | undefined> {
  if (
    histories.some(({ subject }) => namedRegistryId(config, subject) !== read)
  )
    return "the configuration file names another registry than the running Hub reads";
  const clock = createSystemClock();
  const governed = governance({ config, clock });
  const apis = registryApis(config, KEYS.registry, ({ key }) =>
    createRegistryApi({
      fetch: (url, init) => fetch(url, init),
      clock,
      budget: governed.budget,
      store: governed.store,
      requestId: randomUUID,
      governed,
      key,
      token: () => readToken(tokenFile, 0o600),
      writes: true,
    }),
  );
  const registry = namedRegistries(
    config,
    (ownerId) => apis(ownerId).api,
    clock.wallMs,
  ).find((candidate) =>
    histories.every(({ subject }) => candidate.covers(subject)),
  );
  if (!registry) return "no named registry covers every source";
  const written = await registry.extend(histories);
  return isRefusal(written) ? written.reason : undefined;
}

/** Ask the running Hub what the registry lacks, write that, and ask again. */
export async function carryOver(
  config: SourcesConfig,
  tokenFile: string,
  toRegistry: () => Promise<Answer<CarryOver>>,
): Promise<Answer> {
  // The file is read first: a wrong one stops the command before it starts.
  readToken(tokenFile, 0o600);
  const first = await toRegistry();
  if (!first.ok) return first;
  const { owner, missing } = first.value;
  const moved = { ok: true, value: { owner, bindings: "registry" } } as const;
  if (missing === 0) return moved;

  const problem = await writeMissing(config, tokenFile, first.value);
  if (problem) return unwritten(problem);
  const last = await toRegistry();
  if (!last.ok) return last;
  return last.value.missing === 0
    ? moved
    : unwritten("the registry still lacks versions");
}
