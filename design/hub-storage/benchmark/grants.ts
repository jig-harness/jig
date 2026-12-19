// Grants through the real directory operations: record, apply (which writes
// the viewer's scope rows in the same transaction), confirm.
import { BenchmarkError } from "./errors.ts";
import type { JournalEvent } from "./oracle.ts";
import { maintainGrant } from "./project.ts";
import type { Store } from "./store.ts";
import { hostId, repoSlug, scopeDigest, viewerId } from "./workload.ts";

const farFuture = 9_000_000_000_000;
type GrantEvent = Extract<JournalEvent, { k: "grant" }>;

function expectChanged(
  label: string,
  result: { ok: boolean; changed?: boolean },
) {
  if (!result.ok || !result.changed)
    throw new BenchmarkError(
      "refused",
      `${label} was refused: ${JSON.stringify(result)}`,
    );
}

interface Spec {
  readonly subject: string;
  readonly rev: number;
  readonly repos: number[];
  readonly incarnation: string | null;
}

function propagate(
  store: Store,
  spec: Spec,
): { seq: number; record: GrantEvent["record"]; apply: GrantEvent["apply"] } {
  const { subject, rev } = spec;
  const key = { subject, revision: rev, destination: "work" };
  const recordFrom = Date.now();
  const recorded = store.act(undefined, (ops) =>
    ops.recordDirectoryGrant({
      subject,
      revision: rev,
      incarnation: spec.incarnation,
      enabled: true,
      expiresAtMs: farFuture,
      scopeDigest: scopeDigest(subject, rev, spec.repos),
      scope: spec.repos.map(repoSlug),
      destinations: ["work"],
      actor: "bench",
      recordedAtMs: Date.now(),
    }),
  );
  expectChanged("grant record", recorded.result);
  const record = { from: recordFrom, to: Date.now() };
  const applyFrom = Date.now();
  const applied = store.act(maintainGrant(subject), (ops) =>
    ops.applyDirectoryGrant(key),
  );
  expectChanged("grant apply", applied.result);
  const apply = { from: applyFrom, to: Date.now() };
  expectChanged(
    "grant confirm",
    store.act(undefined, (ops) => ops.confirmDirectoryGrant(key, Date.now()))
      .result,
  );
  return { seq: applied.seq, record, apply };
}

/** Grant a viewer a scope; the event goes to the journal. */
export function grantViewer(
  store: Store,
  viewer: number,
  rev: number,
  repos: number[],
): GrantEvent {
  const done = propagate(store, {
    subject: viewerId(viewer),
    rev,
    repos,
    incarnation: null,
  });
  return { k: "grant", viewer, rev, repos, ...done };
}

/** Grant a host, which the claim checks against its boot. */
export function grantHost(store: Store, host: number) {
  propagate(store, {
    subject: hostId(host),
    rev: 1,
    repos: [],
    incarnation: `boot-${hostId(host)}`,
  });
}
