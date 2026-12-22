/** Send connector batches to recovered storage, each under a key of its own. */
import {
  HubStorageError,
  type RecoveredHubStorage,
  type SourceObservation,
} from "../../packages/hub/src/storage/index.ts";

export async function submit(
  store: RecoveredHubStorage,
  observations: SourceObservation[],
  credentialId = "reader",
) {
  const id = crypto.randomUUID();
  try {
    const outcome = await store.recordConnectorBatch(
      {
        hostId: "connector",
        credentialId,
        kind: "forge.observed",
        id,
        idempotencyKey: id,
        payload: { observations },
      },
      observations,
      () => undefined,
    );
    return outcome.ok ? { ok: true, payload: outcome.reply.payload } : outcome;
  } catch (error) {
    if (error instanceof HubStorageError)
      return { ok: false, code: error.code };
    throw error;
  }
}
