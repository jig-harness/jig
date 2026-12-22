// Scope: shared helpers for the checkpoint tests: signing canonical
// checkpoint payloads, constructing services with trusted checkpoint keys,
// matching refusal classes with detail text, and growing long valid histories
// quickly in memory.
import { expect } from "bun:test";
import {
  type Checkpoint,
  type CheckpointPayload,
  checkpointSigningBytes,
  serializeCheckpoint,
} from "../checkpoint.ts";
import { sha256Hex } from "../digest.ts";
import type { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import { createSourceBindings } from "../service.ts";
import {
  type CheckpointPublicKey,
  type CheckpointSigner,
  encodeBase64Url,
} from "../signing.ts";
import { BRANCH, LOCATION, manualClock, recordText } from "./fixtures.ts";

/** Signs `payload` with `signer` and returns the canonical checkpoint text. */
export async function signCheckpoint(
  payload: CheckpointPayload,
  signer: CheckpointSigner,
): Promise<string> {
  const bytes = checkpointSigningBytes(payload, signer.keyId, "ed25519");
  const signature = encodeBase64Url(await signer.sign(bytes));
  const checkpoint: Checkpoint = {
    ...payload,
    authority: { keyId: signer.keyId, algorithm: "ed25519", signature },
  };
  return serializeCheckpoint(checkpoint);
}

/** A service configured with `checkpointKeys` over `store`. */
export function withKeys(
  store: Parameters<typeof createSourceBindings>[0]["store"],
  checkpointKeys: readonly CheckpointPublicKey[],
  clock = manualClock(),
  location = LOCATION,
) {
  return createSourceBindings({
    store,
    location,
    nowMs: clock.nowMs,
    checkpointKeys,
  });
}

/** Matches a `403 authority-unverified` refusal whose reason starts with `cls:` and includes `detail`. */
export function refusedWith(cls: string, detail: string) {
  const escapeRegex = (text: string) =>
    text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return {
    status: 403,
    code: "authority-unverified",
    reason: expect.stringMatching(
      new RegExp(`^${escapeRegex(cls)}: .*${escapeRegex(detail)}`),
    ),
  };
}

/** Appends `count` valid unrelated-subject commits directly to `store`, returning the final head. */
export async function appendFillerCommits(
  store: MemoryGitRefStore,
  count: number,
  prefix: string,
  startMs: number,
): Promise<string> {
  let head = (await store.readRef(BRANCH)) as string;
  const path = `repos/${prefix}.json`;
  let priorDigest: string | null = null;
  let generation = 1;
  const existing = await store.readFile(head, path);
  if (existing !== null) {
    priorDigest = await sha256Hex(existing);
    const parsed = JSON.parse(existing) as { authorityGeneration: number };
    generation = parsed.authorityGeneration + 1;
  }
  for (let i = 0; i < count; i += 1) {
    const text = recordText({
      authorityGeneration: generation + i,
      updatedAtMs: startMs + i,
      priorDigest,
    });
    const commit = await store.writeCommit({
      parent: head,
      files: { [path]: text },
      message: `filler ${prefix} ${i}`,
      timeMs: startMs + i,
    });
    const swapped = await store.updateRef(BRANCH, commit, head);
    if (swapped !== "updated") throw new Error("filler swap failed");
    head = commit;
    priorDigest = await sha256Hex(text);
  }
  return head;
}
