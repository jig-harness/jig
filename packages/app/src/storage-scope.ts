// Scope: one saved list per viewer identity, shared by the browser's
// recovery records and the Hub token correlation ids they belong to.

export interface StoredScope<T> {
  readonly instanceId: string;
  readonly principalId: string;
  readonly items: readonly T[];
}

export interface ScopeStore<T> {
  readonly version: number;
  readonly readItem: (value: unknown) => T | undefined;
}

function readScope<T>(
  value: unknown,
  store: ScopeStore<T>,
): StoredScope<T> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const read = value as Record<string, unknown>;
  if (
    typeof read.instanceId !== "string" ||
    typeof read.principalId !== "string" ||
    !Array.isArray(read.items)
  )
    return undefined;
  const items: T[] = [];
  for (const item of read.items) {
    const parsed = store.readItem(item);
    if (parsed !== undefined) items.push(parsed);
  }
  return {
    instanceId: read.instanceId,
    principalId: read.principalId,
    items,
  };
}

export function readScopes<T>(
  raw: string,
  store: ScopeStore<T>,
): StoredScope<T>[] | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return undefined;
    const read = value as Record<string, unknown>;
    if (read.v !== store.version || !Array.isArray(read.scopes))
      return undefined;
    const scopes: StoredScope<T>[] = [];
    for (const item of read.scopes) {
      const scope = readScope(item, store);
      if (scope) scopes.push(scope);
    }
    return scopes;
  } catch (error) {
    void error;
    return undefined;
  }
}

/** The saved list `scopes` holds for one identity, as a mutable copy. */
export function scopeItems<T>(
  scopes: readonly StoredScope<T>[],
  instanceId: string,
  principalId: string,
): T[] {
  return [
    ...(scopes.find(
      (scope) =>
        scope.instanceId === instanceId && scope.principalId === principalId,
    )?.items ?? []),
  ];
}

/** `scopes` with one identity's list replaced, or removed when empty. */
export function withScope<T>(
  scopes: readonly StoredScope<T>[],
  instanceId: string,
  principalId: string,
  items: readonly T[],
): readonly StoredScope<T>[] {
  const others = scopes.filter(
    (scope) =>
      scope.instanceId !== instanceId || scope.principalId !== principalId,
  );
  return items.length === 0
    ? others
    : [...others, { instanceId, principalId, items }];
}
