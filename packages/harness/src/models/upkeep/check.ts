// Scope: compare publisher reads with Jig's model references. This calculation
// uses UTC calendar dates and can be repeated from the same records.
export interface ModelReference {
  readonly maker: string;
  readonly supplier: string;
  readonly model: string;
}

export type ModelEvidence = {
  readonly model: string;
  readonly maker?: string;
  readonly retiresOn?: string;
  readonly retirementScope?: string;
};

export interface Observation {
  readonly source: string;
  readonly maker: string;
  readonly supplier: string;
  readonly coverage: "model-list" | "lifecycle";
  readonly status: "fresh" | "stale" | "unavailable" | "missing";
  readonly observedOn: string | null;
  readonly models: readonly ModelEvidence[];
  readonly failure?: string;
  readonly onlyModel?: string;
  readonly partial?: true;
}

type Evidence = ModelReference & {
  readonly source: string;
  readonly observedOn: string;
};

type Retirement = Evidence & {
  readonly retiresOn: string;
};

type Change = Evidence & {
  readonly kind: "added" | "disappeared-undated";
};

export function modelKey(model: ModelReference): string {
  return JSON.stringify([model.maker, model.supplier, model.model]);
}

function resolveMakers(
  references: readonly ModelReference[],
  observations: readonly Observation[],
): ModelReference[] {
  const makers = new Map<string, Set<string>>();
  const keyOf = (supplier: string, model: string) =>
    JSON.stringify([supplier, model]);
  for (const source of observations) {
    if (source.status !== "fresh") continue;
    for (const item of source.models) {
      const key = keyOf(source.supplier, item.model);
      const known = makers.get(key) ?? new Set<string>();
      known.add(item.maker ?? source.maker);
      makers.set(key, known);
    }
  }
  const resolved = references.map((ref) => {
    if (ref.maker !== "Unknown") return ref;
    const named = makers.get(keyOf(ref.supplier, ref.model));
    const [maker] = named?.size === 1 ? named : [];
    return maker === undefined ? ref : { ...ref, maker };
  });
  return [...new Map(resolved.map((ref) => [modelKey(ref), ref])).values()];
}

export interface CheckResult {
  readonly day: string;
  readonly coverage: readonly Omit<Observation, "models">[];
  readonly missing: readonly ModelReference[];
  readonly changes: readonly Change[];
  readonly retirements: readonly Retirement[];
  readonly warnings: readonly Retirement[];
  readonly conflictingNotices: readonly Retirement[];
  /** Last good list per source, kept across outages for the next comparison. */
  readonly lists: Readonly<Record<string, readonly ModelEvidence[]>>;
  /** Last warned date for each source and model, while its notice remains. */
  readonly warned: readonly Retirement[];
}

function evidence(
  model: ModelEvidence,
  from: Observation,
  observedOn: string,
): Evidence {
  return {
    maker: model.maker ?? from.maker,
    supplier: from.supplier,
    model: model.model,
    source: from.source,
    observedOn,
  };
}

function listChanges(
  source: Observation,
  date: string,
  previous: readonly ModelEvidence[] | undefined,
  known: ReadonlySet<string>,
  dated: ReadonlySet<string>,
): Change[] {
  const cited = (model: ModelEvidence) => evidence(model, source, date);
  const oldKeys = previous
    ? new Set(previous.map((model) => modelKey(cited(model))))
    : known;
  const newKeys = new Set(source.models.map((model) => modelKey(cited(model))));
  const added = source.models
    .map(cited)
    .filter((model) => !oldKeys.has(modelKey(model)));
  const gone = (previous ?? []).map(cited).filter((model) => {
    const key = modelKey(model);
    return !newKeys.has(key) && !dated.has(key);
  });
  return [
    ...added.map((model): Change => ({ ...model, kind: "added" })),
    ...gone.map((model): Change => ({ ...model, kind: "disappeared-undated" })),
  ];
}

function datedNotices(observations: readonly Observation[]): Retirement[] {
  return observations.flatMap((source) => {
    const { observedOn } = source;
    if (source.status !== "fresh" || observedOn === null) return [];
    return source.models.flatMap((model) =>
      model.retiresOn === undefined || model.retirementScope !== undefined
        ? []
        : [
            {
              ...evidence(model, source, observedOn),
              retiresOn: model.retiresOn,
            },
          ],
    );
  });
}

function updateWarnings(
  day: string,
  retirements: readonly Retirement[],
  observations: readonly Observation[],
  conflicts: ReadonlySet<string>,
  known: ReadonlySet<string>,
  previous: CheckResult | undefined,
): Pick<CheckResult, "warned" | "warnings"> {
  const until = Temporal.PlainDate.from(day).add({ days: 30 }).toString();
  const incomplete = new Set(
    observations
      .filter(({ status, partial }) => status !== "fresh" || partial === true)
      .map(({ source }) => source),
  );
  const prior = new Map(
    (previous?.warned ?? []).map((notice) => [modelKey(notice), notice]),
  );
  const warned = new Map(
    [...prior].filter(
      ([key, notice]) => incomplete.has(notice.source) || conflicts.has(key),
    ),
  );
  const warnings: Retirement[] = [];
  for (const notice of retirements) {
    const key = modelKey(notice);
    const old = prior.get(key);
    warned.delete(key);
    if (notice.retiresOn === old?.retiresOn) warned.set(key, notice);
    else if (
      known.has(key) &&
      notice.retiresOn >= day &&
      notice.retiresOn <= until
    ) {
      warned.set(key, notice);
      warnings.push(notice);
    }
  }
  return { warned: [...warned.values()], warnings };
}

export function checkModels(
  day: string,
  references: readonly ModelReference[],
  observations: readonly Observation[],
  previous?: CheckResult,
): CheckResult {
  const resolved = resolveMakers(references, observations);
  const known = new Set(resolved.map(modelKey));
  const notices = datedNotices(observations);
  const dated = new Set(notices.map(modelKey));
  const lists = { ...previous?.lists };
  const seen = new Set<string>();
  const changes = observations.flatMap((source) => {
    const { observedOn } = source;
    if (source.status !== "fresh" || observedOn === null) return [];
    for (const model of source.models)
      seen.add(modelKey(evidence(model, source, observedOn)));
    if (source.coverage !== "model-list") return [];
    const result = listChanges(
      source,
      observedOn,
      lists[source.source],
      known,
      dated,
    );
    lists[source.source] = source.models;
    return result;
  });
  const byModel = new Map<string, Retirement>();
  const conflicts = new Set<string>();
  for (const notice of notices) {
    const key = modelKey(notice);
    const existing = byModel.get(key);
    if (existing === undefined) byModel.set(key, notice);
    else if (existing.retiresOn !== notice.retiresOn) conflicts.add(key);
  }
  const current = [...byModel.entries()]
    .filter(([key]) => !conflicts.has(key))
    .map(([, notice]) => notice);
  const conflictingNotices = notices.filter((notice) => {
    const key = modelKey(notice);
    return known.has(key) && conflicts.has(key);
  });
  return {
    day,
    coverage: observations.map(({ models: _models, ...coverage }) => coverage),
    missing: resolved.filter((model) => !seen.has(modelKey(model))),
    changes,
    retirements: current.filter((notice) => known.has(modelKey(notice))),
    conflictingNotices,
    ...updateWarnings(day, current, observations, conflicts, known, previous),
    lists,
  };
}
